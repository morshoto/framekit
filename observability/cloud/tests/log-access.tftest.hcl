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

run "independent_log_approval" {
  command = plan
  variables {
    viewer_members        = ["user:reader@example.org"]
    sanitized_log_readers = ["user:operator@example.org"]
  }
  assert {
    condition = (
      keys(google_logging_log_view_iam_member.infrastructure) == ["user:operator@example.org"] &&
      keys(google_project_iam_member.monitoring_viewer) == ["user:reader@example.org"] &&
      alltrue([for grant in google_logging_log_view_iam_member.infrastructure :
        grant.role == "roles/logging.viewAccessor" && grant.parent == "projects/framekit-test" &&
        grant.bucket == "framekit-sanitized-infrastructure" && grant.name == "reviewed-infrastructure"
      ])
    )
    error_message = "Grant only the reviewed infrastructure view, independently of metric readers."
  }
}

run "no_implicit_log_access" {
  command = plan
  variables { viewer_members = ["user:reader@example.org"] }
  assert {
    condition     = length(google_logging_log_view_iam_member.infrastructure) == 0
    error_message = "Metrics must never imply log access."
  }
}

run "no_production_logs" {
  command = plan
  variables {
    environment           = "production"
    sanitized_log_readers = ["user:operator@example.org"]
  }
  expect_failures = [var.sanitized_log_readers]
}
