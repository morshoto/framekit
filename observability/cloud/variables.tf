variable "environment" {
  type = string
  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "Choose staging or production."
  }
}

variable "project_id" {
  type = string
}

variable "use_existing_project" {
  type    = bool
  default = false
  validation {
    condition     = !var.use_existing_project || var.environment == "staging"
    error_message = "An existing project can only be used for staging."
  }
}

variable "folder_id" {
  type    = string
  default = null
  validation {
    condition     = var.use_existing_project || (var.folder_id != null && var.folder_id != "")
    error_message = "A folder ID is required when Terraform creates the project."
  }
}

variable "billing_account" {
  type = string
}

variable "region" {
  type = string
}

variable "budget_units" {
  type = number
  validation {
    condition     = var.budget_units >= 1 && floor(var.budget_units) == var.budget_units
    error_message = "Set a positive whole number in the billing account's currency."
  }
}

variable "viewer_members" {
  type    = set(string)
  default = []
  validation {
    condition     = alltrue([for member in var.viewer_members : can(regex("^(user|group):[^ :]+$", member))])
    error_message = "Supply named user or group principals for read-only Monitoring access."
  }
}

variable "staging_image" {
  type     = string
  default  = null
  nullable = true
  validation {
    condition = var.staging_image == null ? var.staging_tester == null : (
      var.environment == "staging" && var.staging_tester != null &&
      can(regex("^[a-z0-9/_:.-]+@sha256:[a-f0-9]{64}$", var.staging_image)) &&
      startswith(var.staging_image, "${var.region}-docker.pkg.dev/${var.project_id}/telemetry/")
    )
    error_message = "Supply a digest-pinned image in this staging project's telemetry repository and an approved tester together."
  }
}

variable "staging_tester" {
  type     = string
  default  = null
  nullable = true
  validation {
    condition = var.staging_tester == null ? true : (
      can(regex("^serviceAccount:[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\\.iam\\.gserviceaccount\\.com$", var.staging_tester)) &&
      !can(regex("^serviceAccount:telemetry-(deploy|ingest)@", var.staging_tester))
    )
    error_message = "Use one explicit staging test service account distinct from the runtime and deployer."
  }
}

variable "staging_deployment_principal" {
  type     = string
  default  = null
  nullable = true
  validation {
    condition = var.staging_deployment_principal == null ? true : (
      var.environment == "staging" &&
      can(regex("^principal://iam\\.googleapis\\.com/projects/[0-9]+/locations/global/workloadIdentityPools/[a-z0-9-]+/subject/[^*]+$", var.staging_deployment_principal))
    )
    error_message = "Use one exact subject from a dedicated, restricted staging workload identity pool."
  }
}

variable "notification_channels" {
  type    = set(string)
  default = []
  validation {
    condition = length(var.notification_channels) <= 5 && alltrue([
      for channel in var.notification_channels :
      startswith(channel, "projects/${var.project_id}/notificationChannels/") &&
      can(regex("^projects/[^/]+/notificationChannels/[0-9]+$", channel))
    ])
    error_message = "Supply up to five approved Monitoring email channels from this project."
  }
}

variable "staging_access_suspended" {
  description = "Revoke managed staging tester and deployment grants before shutting down the service."
  type        = bool
  default     = false
  nullable    = false
}
