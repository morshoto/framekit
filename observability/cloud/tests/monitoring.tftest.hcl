mock_provider "google" {
  override_during = plan
  mock_resource "google_project" {
    defaults = { number = "123456789012" }
  }
}

variables {
  project_id      = "framekit-test"
  folder_id       = "123456789012"
  billing_account = "000000-000000-000000"
  region          = "us-central1"
  budget_units    = 10
  environment     = "staging"
}

run "release_rehearsal" {
  command = plan
  variables {
    staging_image         = "us-central1-docker.pkg.dev/framekit-test/telemetry/ingestion@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    staging_tester        = "serviceAccount:staging-qa@framekit-test.iam.gserviceaccount.com"
    notification_channels = ["projects/framekit-test/notificationChannels/123"]
    release_trial = {
      baseline       = "0.3.4"
      candidate      = "0.3.5"
      candidate_hour = 7200
    }
  }
  assert {
    condition = (
      keys(google_monitoring_dashboard.aggregate) == ["MCP Reliability", "Product Analytics", "Release Health"] &&
      keys(google_monitoring_alert_policy.health) == ["ingestion", "regression"] &&
      alltrue([for policy in google_monitoring_alert_policy.health :
        toset(policy.notification_channels) == var.notification_channels && policy.enabled
      ])
    )
    error_message = "Rehearsals need all dashboards and both alerts routed to approved channels."
  }
}

run "reject_same_version" {
  command = plan
  variables {
    staging_image         = "us-central1-docker.pkg.dev/framekit-test/telemetry/ingestion@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    staging_tester        = "serviceAccount:staging-qa@framekit-test.iam.gserviceaccount.com"
    notification_channels = ["projects/framekit-test/notificationChannels/123"]
    release_trial = {
      baseline       = "0.3.5"
      candidate      = "0.3.5"
      candidate_hour = 7200
    }
  }
  expect_failures = [var.release_trial]
}

run "shutdown" {
  command = plan
  assert {
    condition     = length(google_monitoring_alert_policy.health) == 0 && length(google_monitoring_dashboard.aggregate) == 0
    error_message = "Do not leave alerts running after shutdown."
  }
}

run "production" {
  command = plan
  variables { environment = "production" }
  assert {
    condition     = length(google_monitoring_alert_policy.health) == 0 && length(google_monitoring_dashboard.aggregate) == 0
    error_message = "No production monitoring rollout."
  }
}
