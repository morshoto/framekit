# No sink or new retention. The owner must inspect the source and view before
# approving access. A Logging view filters records but cannot redact fields.
variable "sanitized_log_readers" {
  type     = set(string)
  default  = []
  nullable = false
  validation {
    condition = length(var.sanitized_log_readers) == 0 || (var.environment == "staging" && alltrue([
      for member in var.sanitized_log_readers : can(regex("^user:[a-z0-9._%+-]+@[a-z0-9.-]+[.][a-z]{2,}$", member)) && !endswith(member, ".gserviceaccount.com")
    ]))
    error_message = "Only separately approved staging Google users may read sanitized infrastructure logs."
  }
}

resource "google_logging_log_view_iam_member" "infrastructure" {
  for_each   = var.sanitized_log_readers
  parent     = "projects/${var.project_id}"
  location   = var.region
  bucket     = "framekit-sanitized-infrastructure"
  name       = "reviewed-infrastructure"
  role       = "roles/logging.viewAccessor"
  member     = each.value
  depends_on = [google_project_service.telemetry]
}
