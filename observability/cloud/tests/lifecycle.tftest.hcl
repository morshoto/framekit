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
  viewer_members  = ["group:telemetry-readers@example.org"]
}

run "mock_deploy" {
  command = plan
  variables {
    environment           = "staging"
    staging_image         = "us-central1-docker.pkg.dev/framekit-test/telemetry/ingestion@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    staging_tester        = "serviceAccount:staging-qa@framekit-test.iam.gserviceaccount.com"
    notification_channels = ["projects/framekit-test/notificationChannels/123"]
  }
  assert {
    condition = (
      google_storage_bucket.aggregates[0].uniform_bucket_level_access &&
      google_storage_bucket.aggregates[0].public_access_prevention == "enforced" &&
      google_storage_bucket.aggregates[0].soft_delete_policy[0].retention_duration_seconds == 0 &&
      one(google_storage_bucket.aggregates[0].lifecycle_rule[0].condition).age == 2 &&
      one(google_storage_bucket.aggregates[0].lifecycle_rule[0].action).type == "Delete" &&
      google_storage_bucket_iam_member.writer[0].bucket == google_storage_bucket.aggregates[0].name &&
      google_storage_bucket_iam_member.writer[0].member == "serviceAccount:${google_service_account.ingestion[0].email}" &&
      toset(google_project_iam_custom_role.aggregates[0].permissions) == toset(["storage.objects.create", "storage.objects.delete", "storage.objects.get"])
    )
    error_message = "Synthetic aggregates require private storage with short cleanup and object-only runtime grants."
  }
  assert {
    condition = (
      toset([for rule in google_billing_budget.telemetry.threshold_rules : rule.threshold_percent]) == toset([0.5, 0.8, 1]) &&
      toset(google_billing_budget.telemetry.all_updates_rule[0].monitoring_notification_channels) == var.notification_channels &&
      !google_billing_budget.telemetry.all_updates_rule[0].disable_default_iam_recipients
    )
    error_message = "Keep default budget recipients alongside approved channels."
  }
}

run "mock_shutdown" {
  command = plan
  variables {
    environment = "staging"
  }
  assert {
    condition = (
      length(google_cloud_run_v2_service.ingestion) == 0 &&
      length(google_cloud_run_v2_service_iam_member.tester) == 0 &&
      length(google_project_iam_member.metric_writer) == 0 &&
      length(google_storage_bucket_iam_member.writer) == 0 &&
      length(google_service_account.ingestion) == 0 &&
      length(google_storage_bucket.aggregates) == 1
    )
    error_message = "Disable service and revoke all writer and tester permissions while preserving private evidence for inspection."
  }
}

run "mock_rollback" {
  command = plan
  variables {
    environment    = "staging"
    staging_image  = "us-central1-docker.pkg.dev/framekit-test/telemetry/ingestion@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    staging_tester = "serviceAccount:staging-qa@framekit-test.iam.gserviceaccount.com"
  }
  assert {
    condition = (
      google_cloud_run_v2_service.ingestion[0].template[0].containers[0].image == var.staging_image &&
      google_cloud_run_v2_service_iam_member.tester[0].member == var.staging_tester &&
      google_storage_bucket.aggregates[0].name == run.mock_deploy.staging_aggregate_bucket
    )
    error_message = "Rollback must restore the approved digest, tester and existing synthetic storage."
  }
}

run "reject_foreign_budget_channel" {
  command = plan
  variables {
    environment           = "staging"
    notification_channels = ["projects/other-project/notificationChannels/123"]
  }
  expect_failures = [var.notification_channels]
}

run "emergency_revoke_before_shutdown" {
  command = plan
  variables {
    environment                  = "staging"
    staging_image                = "us-central1-docker.pkg.dev/framekit-test/telemetry/ingestion@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    staging_tester               = "serviceAccount:staging-qa@framekit-test.iam.gserviceaccount.com"
    staging_deployment_principal = "principal://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/staging-ci/subject/repo:morshoto/framekit:ref:refs/heads/main"
    staging_access_suspended     = true
  }
  assert {
    condition = (
      length(google_cloud_run_v2_service_iam_member.tester) == 0 &&
      length(google_cloud_run_v2_service_iam_member.deployer) == 0 &&
      length(google_service_account_iam_member.deployer_act_as) == 0 &&
      length(google_service_account_iam_member.federated_deployer) == 0 &&
      length(google_artifact_registry_repository_iam_member.publisher) == 0
    )
    error_message = "Suspension must revoke tester and deployment grants."
  }
  assert {
    condition = (
      length(google_service_account.deployment) == 1 &&
      google_cloud_run_v2_service.ingestion[0].template[0].containers[0].image == var.staging_image &&
      !google_cloud_run_v2_service.ingestion[0].invoker_iam_disabled &&
      google_storage_bucket.aggregates[0].name == run.mock_deploy.staging_aggregate_bucket
    )
    error_message = "Keep the candidate and identities in place to verify denial before shutdown."
  }
}
