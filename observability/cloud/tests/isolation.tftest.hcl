mock_provider "google" {
  override_during = plan
  mock_resource "google_project" {
    defaults = { number = "123456789012" }
  }
  mock_data "google_project" {
    defaults = {
      number          = "234567890123"
      billing_account = "000000-000000-000000"
    }
  }
  mock_resource "google_service_account" {
    defaults = {
      email = "telemetry-ingest@framekit-test.iam.gserviceaccount.com"
      name  = "projects/framekit-test/serviceAccounts/telemetry-ingest@framekit-test.iam.gserviceaccount.com"
    }
  }
}

variables {
  project_id      = "framekit-test"
  folder_id       = "123456789012"
  billing_account = "000000-000000-000000"
  region          = "us-central1"
  budget_units    = 10
}

run "production_has_no_service_or_deployment_identity" {
  command = plan

  variables {
    environment = "production"
  }

  assert {
    condition     = length(google_cloud_run_v2_service.ingestion) == 0 && length(google_service_account.ingestion) == 0 && length(google_service_account.deployment) == 0 && length(google_storage_bucket.aggregates) == 0 && length(google_storage_bucket_iam_member.writer) == 0 && length(google_project_iam_custom_role.revision_update) == 0
    error_message = "Production must have no ingestion service or writer."
  }

  assert {
    condition     = google_logging_project_exclusion.telemetry.filter == "resource.type = \"cloud_run_revision\""
    error_message = "The default sink must exclude all revision logs, including request, container and system logs."
  }
}

run "staging_is_off_without_a_candidate" {
  command = plan

  variables {
    environment = "staging"
  }

  assert {
    condition     = length(google_cloud_run_v2_service.ingestion) == 0
    error_message = "Staging must remain off until an approved image and invoker are supplied."
  }
}

run "staging_uses_authenticated_bounded_ingress" {
  override_resource {
    target          = google_project_iam_custom_role.reader[0]
    override_during = plan
    values          = { name = "projects/framekit-test/roles/framekitAggregateReader" }
  }
  command = plan

  override_resource {
    target          = google_project_iam_custom_role.revision_update[0]
    override_during = plan
    values = {
      name = "projects/framekit-test/roles/framekitSyntheticRevisionUpdater"
    }
  }

  override_resource {
    target          = google_service_account.deployment[0]
    override_during = plan
    values = {
      email = "telemetry-deploy@framekit-test.iam.gserviceaccount.com"
      name  = "projects/framekit-test/serviceAccounts/telemetry-deploy@framekit-test.iam.gserviceaccount.com"
    }
  }

  variables {
    environment                  = "staging"
    staging_image                = "us-central1-docker.pkg.dev/framekit-test/telemetry/ingestion@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    staging_tester               = "serviceAccount:staging-qa@framekit-test.iam.gserviceaccount.com"
    viewer_members               = ["user:reader@example.org"]
    staging_deployment_principal = "principal://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/staging-ci/subject/repo:morshoto/framekit:ref:refs/heads/main"
  }

  assert {
    condition = (
      google_cloud_run_v2_service.ingestion[0].invoker_iam_disabled == false &&
      google_cloud_run_v2_service.ingestion[0].template[0].scaling[0].max_instance_count == 1 &&
      google_cloud_run_v2_service.ingestion[0].template[0].max_instance_request_concurrency == 4 &&
      google_cloud_run_v2_service_iam_member.tester[0].member == var.staging_tester
    )
    error_message = "Synthetic staging requires authenticated invocation and bounded capacity."
  }

  assert {
    condition = (
      google_service_account_iam_member.federated_deployer[0].member == var.staging_deployment_principal &&
      google_cloud_run_v2_service_iam_member.deployer[0].role == google_project_iam_custom_role.revision_update[0].name &&
      toset(google_project_iam_custom_role.revision_update[0].permissions) == toset(["run.services.get", "run.services.update"]) &&
      google_cloud_run_v2_service_iam_member.deployer[0].member == "serviceAccount:telemetry-deploy@framekit-test.iam.gserviceaccount.com" &&
      google_cloud_run_v2_service_iam_member.deployer[0].member != google_project_iam_member.metric_writer[0].member &&
      google_cloud_run_v2_service_iam_member.tester[0].role == "roles/run.invoker" &&
      google_project_iam_member.monitoring_viewer["user:reader@example.org"].role == "projects/framekit-test/roles/framekitAggregateReader"
    )
    error_message = "Deployment, invocation, and Monitoring read access must use separate grants."
  }

  assert {
    condition     = google_billing_budget.telemetry.budget_filter[0].projects == toset(["projects/123456789012"])
    error_message = "The billing alert must cover only this deployment project."
  }
}

run "production_rejects_a_candidate" {
  command = plan

  variables {
    environment    = "production"
    staging_image  = "us-central1-docker.pkg.dev/framekit-test/telemetry/ingestion@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    staging_tester = "serviceAccount:staging-qa@framekit-test.iam.gserviceaccount.com"
  }

  expect_failures = [var.staging_image]
}

run "staging_can_use_an_existing_project" {
  command = plan

  variables {
    environment          = "staging"
    use_existing_project = true
    folder_id            = null
  }

  assert {
    condition = (
      length(google_project.telemetry) == 0 &&
      google_project_service.telemetry["logging.googleapis.com"].project == var.project_id &&
      google_billing_budget.telemetry.budget_filter[0].projects == toset(["projects/234567890123"]) &&
      length(google_cloud_run_v2_service.ingestion) == 0
    )
    error_message = "Existing staging must use the supplied project and its number without managing the project or activating ingestion."
  }
}

run "existing_project_requires_the_configured_billing_account" {
  command = plan

  variables {
    environment          = "staging"
    use_existing_project = true
    billing_account      = "111111-111111-111111"
  }

  expect_failures = [data.google_project.existing]
}

run "production_rejects_an_existing_staging_project" {
  command = plan

  variables {
    environment          = "production"
    use_existing_project = true
  }

  expect_failures = [var.use_existing_project]
}

run "deployer_cannot_invoke" {
  command = plan
  variables {
    environment    = "staging"
    staging_image  = "us-central1-docker.pkg.dev/framekit-test/telemetry/ingestion@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    staging_tester = "serviceAccount:telemetry-deploy@framekit-test.iam.gserviceaccount.com"
  }
  expect_failures = [var.staging_tester]
}

run "runtime_cannot_invoke" {
  command = plan
  variables {
    environment    = "staging"
    staging_image  = "us-central1-docker.pkg.dev/framekit-test/telemetry/ingestion@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    staging_tester = "serviceAccount:telemetry-ingest@framekit-test.iam.gserviceaccount.com"
  }
  expect_failures = [var.staging_tester]
}

run "only_named_metrics_readers" {
  command = plan
  variables {
    environment    = "staging"
    viewer_members = ["user:reader@example.org"]
  }
  assert {
    condition = (
      keys(google_project_iam_member.monitoring_viewer) == ["user:reader@example.org"] &&
      toset(google_project_iam_custom_role.reader[0].permissions) == toset([
        "monitoring.dashboards.get", "monitoring.dashboards.list", "monitoring.timeSeries.list",
        "monitoring.metricDescriptors.get", "monitoring.metricDescriptors.list",
        "monitoring.monitoredResourceDescriptors.get", "monitoring.monitoredResourceDescriptors.list"
      ])
    )
    error_message = "No implicit contributors, logs, writes or administration."
  }
}

run "revoke_all" {
  command = plan
  variables { environment = "staging" }
  assert {
    condition     = length(google_project_iam_member.monitoring_viewer) == 0
    error_message = "Removing approvals must remove every reader binding."
  }
}

run "reject_group" {
  command = plan
  variables {
    environment    = "staging"
    viewer_members = ["group:contributors@example.org"]
  }
  expect_failures = [var.viewer_members]
}

run "reject_production_access" {
  command = plan
  variables {
    environment    = "production"
    viewer_members = ["user:reader@example.org"]
  }
  expect_failures = [var.viewer_members]
}
