terraform {
  backend "gcs" {}

  required_version = ">= 1.13, < 2.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "7.4.0"
    }
  }
}

provider "google" {
  region = var.region
}

locals {
  project_id     = var.use_existing_project ? data.google_project.existing[0].project_id : google_project.telemetry[0].project_id
  project_number = var.use_existing_project ? data.google_project.existing[0].number : google_project.telemetry[0].number
  deploy_staging = var.environment == "staging" && var.staging_image != null && var.staging_tester != null
  services = toset(concat(["logging.googleapis.com", "monitoring.googleapis.com"], var.environment == "staging" ? [
    "artifactregistry.googleapis.com",
    "iam.googleapis.com",
    "run.googleapis.com",
    "storage.googleapis.com",
  ] : []))
}

resource "terraform_data" "environment" {
  triggers_replace = var.environment

  lifecycle {
    prevent_destroy = true
  }
}

moved {
  from = google_project.telemetry
  to   = google_project.telemetry[0]
}

resource "google_project" "telemetry" {
  count               = var.use_existing_project ? 0 : 1
  project_id          = var.project_id
  name                = "Framekit telemetry ${var.environment}"
  folder_id           = var.folder_id
  billing_account     = var.billing_account
  auto_create_network = false
  deletion_policy     = "PREVENT"
}

data "google_project" "existing" {
  count      = var.use_existing_project ? 1 : 0
  project_id = var.project_id

  lifecycle {
    postcondition {
      condition     = self.billing_account != "" && self.billing_account == var.billing_account
      error_message = "Link the existing staging project to the configured billing account before planning telemetry resources."
    }
  }
}

resource "google_project_service" "telemetry" {
  for_each           = local.services
  project            = local.project_id
  service            = each.value
  disable_on_destroy = false
}

resource "google_logging_project_exclusion" "telemetry" {
  name        = "discard-cloud-run-revision-logs"
  project     = local.project_id
  description = "Exclude request, container, and system logs from the Default sink."
  filter      = "resource.type = \"cloud_run_revision\""
  depends_on  = [google_project_service.telemetry]
}

# This permission boundary is the dedicated project and its metrics scope.
resource "google_project_iam_custom_role" "reader" {
  count   = var.environment == "staging" ? 1 : 0
  project = local.project_id
  role_id = "framekitAggregateReader"
  title   = "Framekit staging dashboard reader"
  permissions = [
    "monitoring.dashboards.get", "monitoring.dashboards.list", "monitoring.timeSeries.list",
    "monitoring.metricDescriptors.get", "monitoring.metricDescriptors.list",
    "monitoring.monitoredResourceDescriptors.get", "monitoring.monitoredResourceDescriptors.list"
  ]
  depends_on = [google_project_service.telemetry]
}

resource "google_project_iam_member" "monitoring_viewer" {
  for_each   = var.viewer_members
  project    = local.project_id
  role       = google_project_iam_custom_role.reader[0].name
  member     = each.value
  depends_on = [google_project_service.telemetry]
}

resource "google_billing_budget" "telemetry" {
  billing_account = var.billing_account
  display_name    = "Framekit telemetry ${var.environment}"

  budget_filter {
    projects = ["projects/${local.project_number}"]
  }

  amount {
    specified_amount {
      units = var.budget_units
    }
  }

  dynamic "all_updates_rule" {
    for_each = length(var.notification_channels) > 0 ? [1] : []
    content {
      monitoring_notification_channels = var.notification_channels
      disable_default_iam_recipients   = false
    }
  }

  dynamic "threshold_rules" {
    for_each = [0.5, 0.8, 1.0]
    content {
      threshold_percent = threshold_rules.value
    }
  }
}

resource "google_artifact_registry_repository" "staging" {
  count         = var.environment == "staging" ? 1 : 0
  project       = local.project_id
  location      = var.region
  repository_id = "telemetry"
  format        = "DOCKER"
  depends_on    = [google_project_service.telemetry]
}

resource "google_service_account" "ingestion" {
  count        = local.deploy_staging ? 1 : 0
  project      = local.project_id
  account_id   = "telemetry-ingest"
  display_name = "Synthetic staging metric writer"
  depends_on   = [google_project_service.telemetry]
}

resource "google_project_iam_member" "metric_writer" {
  count   = local.deploy_staging ? 1 : 0
  project = local.project_id
  role    = "roles/monitoring.metricWriter"
  member  = "serviceAccount:${google_service_account.ingestion[0].email}"
}

resource "google_cloud_run_v2_service" "ingestion" {
  count                = local.deploy_staging ? 1 : 0
  name                 = "framekit-telemetry-staging"
  location             = var.region
  project              = local.project_id
  ingress              = "INGRESS_TRAFFIC_ALL"
  invoker_iam_disabled = false
  deletion_protection  = false

  template {
    service_account                  = google_service_account.ingestion[0].email
    timeout                          = "5s"
    max_instance_request_concurrency = 4

    scaling {
      min_instance_count = 0
      max_instance_count = 1
    }

    containers {
      image = var.staging_image

      resources {
        limits   = { cpu = "1", memory = "256Mi" }
        cpu_idle = true
      }

      env {
        name  = "FRAMEKIT_TELEMETRY_STAGE"
        value = "synthetic"
      }

      env {
        name  = "FRAMEKIT_TELEMETRY_PROJECT"
        value = local.project_id
      }

      env {
        name  = "FRAMEKIT_TELEMETRY_BUCKET"
        value = google_storage_bucket.aggregates[0].name
      }
    }
  }

  depends_on = [google_logging_project_exclusion.telemetry, google_project_iam_member.metric_writer, google_storage_bucket_iam_member.writer, google_billing_budget.telemetry]
}

resource "google_cloud_run_v2_service_iam_member" "tester" {
  count    = local.deploy_staging ? 1 : 0
  project  = local.project_id
  location = var.region
  name     = google_cloud_run_v2_service.ingestion[0].name
  role     = "roles/run.invoker"
  member   = var.staging_tester
}

output "staging_ingestion_url" {
  value = one(google_cloud_run_v2_service.ingestion[*].uri)
}

# Keep deploy access separate from the synthetic test invoke and Monitoring viewer roles.
resource "google_service_account" "deployment" {
  count        = var.staging_deployment_principal == null ? 0 : 1
  project      = local.project_id
  account_id   = "telemetry-deploy"
  display_name = "Keyless staging image publisher and deployer"
  depends_on   = [google_project_service.telemetry]
}

resource "google_service_account_iam_member" "federated_deployer" {
  count              = length(google_service_account.deployment)
  service_account_id = google_service_account.deployment[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = var.staging_deployment_principal
}

resource "google_artifact_registry_repository_iam_member" "publisher" {
  count      = length(google_service_account.deployment)
  project    = local.project_id
  location   = var.region
  repository = google_artifact_registry_repository.staging[0].name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.deployment[0].email}"
}

# roles/run.developer includes invocation. Keep the deployer unable to call
# the service or change the IAM policy even while an update is authorized.
resource "google_project_iam_custom_role" "revision_update" {
  count       = var.environment == "staging" ? 1 : 0
  project     = local.project_id
  role_id     = "framekitSyntheticRevisionUpdater"
  title       = "Framekit synthetic service revision updater"
  permissions = ["run.services.get", "run.services.update"]
  depends_on  = [google_project_service.telemetry]
}

resource "google_cloud_run_v2_service_iam_member" "deployer" {
  count    = local.deploy_staging ? length(google_service_account.deployment) : 0
  project  = local.project_id
  location = var.region
  name     = google_cloud_run_v2_service.ingestion[0].name
  role     = google_project_iam_custom_role.revision_update[0].name
  member   = "serviceAccount:${google_service_account.deployment[0].email}"
}

resource "google_service_account_iam_member" "deployer_act_as" {
  count              = local.deploy_staging ? length(google_service_account.deployment) : 0
  service_account_id = google_service_account.ingestion[0].name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.deployment[0].email}"
}

# The writer replaces one synthetic object per UTC hour using generation preconditions.
# Keep data across service shutdown, without retaining historical object generations.
resource "google_storage_bucket" "aggregates" {
  count                       = var.environment == "staging" ? 1 : 0
  project                     = local.project_id
  name                        = "${local.project_id}-telemetry-synthetic"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false

  soft_delete_policy {
    retention_duration_seconds = 0
  }

  lifecycle_rule {
    action {
      type = "Delete"
    }
    condition {
      age = 2
    }
  }

  depends_on = [google_project_service.telemetry]
}

resource "google_project_iam_custom_role" "aggregates" {
  count       = var.environment == "staging" ? 1 : 0
  project     = local.project_id
  role_id     = "framekitSyntheticAggregateWriter"
  title       = "Framekit synthetic aggregate object writer"
  permissions = ["storage.objects.get", "storage.objects.create", "storage.objects.delete"]
  depends_on  = [google_project_service.telemetry]
}

resource "google_storage_bucket_iam_member" "writer" {
  count  = local.deploy_staging ? 1 : 0
  bucket = google_storage_bucket.aggregates[0].name
  role   = google_project_iam_custom_role.aggregates[0].name
  member = "serviceAccount:${google_service_account.ingestion[0].email}"
}

output "staging_aggregate_bucket" {
  value = one(google_storage_bucket.aggregates[*].name)
}
