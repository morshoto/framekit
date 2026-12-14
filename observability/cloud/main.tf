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
  deploy_staging = var.environment == "staging" && var.staging_image != null && var.staging_tester != null
  services = toset(concat(["logging.googleapis.com", "monitoring.googleapis.com"], var.environment == "staging" ? [
    "artifactregistry.googleapis.com",
    "iam.googleapis.com",
    "run.googleapis.com",
  ] : []))
}

resource "terraform_data" "environment" {
  triggers_replace = var.environment

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_project" "telemetry" {
  project_id          = var.project_id
  name                = "Framekit telemetry ${var.environment}"
  folder_id           = var.folder_id
  billing_account     = var.billing_account
  auto_create_network = false
  deletion_policy     = "PREVENT"
}

resource "google_project_service" "telemetry" {
  for_each           = local.services
  project            = google_project.telemetry.project_id
  service            = each.value
  disable_on_destroy = false
}

resource "google_logging_project_exclusion" "telemetry" {
  name        = "discard-cloud-run-revision-logs"
  project     = google_project.telemetry.project_id
  description = "Exclude request, container, and system logs from the Default sink."
  filter      = "resource.type = \"cloud_run_revision\""
  depends_on  = [google_project_service.telemetry]
}

resource "google_project_iam_member" "monitoring_viewer" {
  for_each   = var.viewer_members
  project    = google_project.telemetry.project_id
  role       = "roles/monitoring.viewer"
  member     = each.value
  depends_on = [google_project_service.telemetry]
}

resource "google_billing_budget" "telemetry" {
  billing_account = var.billing_account
  display_name    = "Framekit telemetry ${var.environment}"

  budget_filter {
    projects = ["projects/${google_project.telemetry.number}"]
  }

  amount {
    specified_amount {
      units = var.budget_units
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
  project       = google_project.telemetry.project_id
  location      = var.region
  repository_id = "telemetry"
  format        = "DOCKER"
  depends_on    = [google_project_service.telemetry]
}

resource "google_service_account" "ingestion" {
  count        = local.deploy_staging ? 1 : 0
  project      = google_project.telemetry.project_id
  account_id   = "telemetry-ingest"
  display_name = "Synthetic staging metric writer"
  depends_on   = [google_project_service.telemetry]
}

resource "google_project_iam_member" "metric_writer" {
  count   = local.deploy_staging ? 1 : 0
  project = google_project.telemetry.project_id
  role    = "roles/monitoring.metricWriter"
  member  = "serviceAccount:${google_service_account.ingestion[0].email}"
}

resource "google_cloud_run_v2_service" "ingestion" {
  count                = local.deploy_staging ? 1 : 0
  name                 = "framekit-telemetry-staging"
  location             = var.region
  project              = google_project.telemetry.project_id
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
    }
  }

  depends_on = [google_logging_project_exclusion.telemetry, google_project_iam_member.metric_writer]
}

resource "google_cloud_run_v2_service_iam_member" "tester" {
  count    = local.deploy_staging ? 1 : 0
  project  = google_project.telemetry.project_id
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
  project      = google_project.telemetry.project_id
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
  project    = google_project.telemetry.project_id
  location   = var.region
  repository = google_artifact_registry_repository.staging[0].name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.deployment[0].email}"
}

resource "google_cloud_run_v2_service_iam_member" "deployer" {
  count    = local.deploy_staging ? length(google_service_account.deployment) : 0
  project  = google_project.telemetry.project_id
  location = var.region
  name     = google_cloud_run_v2_service.ingestion[0].name
  role     = "roles/run.developer"
  member   = "serviceAccount:${google_service_account.deployment[0].email}"
}

resource "google_service_account_iam_member" "deployer_act_as" {
  count              = local.deploy_staging ? length(google_service_account.deployment) : 0
  service_account_id = google_service_account.ingestion[0].name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.deployment[0].email}"
}
