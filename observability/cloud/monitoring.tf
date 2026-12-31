variable "release_trial" {
  description = "Two isolated synthetic runs. Candidate UTC hour start in Unix seconds, baseline immediately before."
  type = object({
    baseline       = string
    candidate      = string
    candidate_hour = number
  })
  default = null
  validation {
    condition = var.release_trial == null ? true : try(
      var.environment == "staging" && var.staging_image != null && length(var.notification_channels) > 0 &&
      var.release_trial.candidate_hour >= 3600 && var.release_trial.candidate_hour % 3600 == 0 &&
      var.release_trial.baseline != var.release_trial.candidate && alltrue([
        for version in [var.release_trial.baseline, var.release_trial.candidate] :
        can(regex("^[0-9]{1,4}[.][0-9]{1,4}[.][0-9]{1,4}$", version))
    ]), false)
    error_message = "Use distinct numeric releases, a UTC hour boundary, approved channels and an active staging candidate."
  }
}

locals {
  prefix     = "custom_googleapis_com:framekit_synthetic_v1_framekit_"
  executions = "${local.prefix}mcp_tool_executions{monitored_resource=\"global\""
  # The publisher timestamps at hour end and seals one hour later. Select
  # exactly one sample per series, even when the evaluation minute changes.
  trial   = var.release_trial
  start   = try(local.trial.candidate_hour + 7200, 0)
  window  = "(vector(time()) >= ${local.start} < ${local.start + 3600})"
  offsets = { baseline = "2h", candidate = "1h" }
  totals = { for key, offset in local.offsets :
    key => "sum(sum_over_time(${local.executions}}[1h] offset ${offset}))"
  }
  rates = { for key, offset in local.offsets :
    key => "(sum(sum_over_time(${local.executions},outcome=\"failed\"}[1h] offset ${offset})) / ${local.totals[key]})"
  }
  samples = "(${local.totals.baseline} >= 100) and (${local.totals.candidate} >= 100) and ${local.window}"
  versions = local.trial == null ? {} : {
    for key, offset in local.offsets :
    "Assigned ${key} ${local.trial[key]} executions" => "${local.totals[key]} and ${local.window}"
  }
  requests = "run_googleapis_com:request_count{monitored_resource=\"cloud_run_revision\",service_name=\"framekit-telemetry-staging\""
  traffic  = "sum(increase(${local.requests}}[15m]))"
  errors   = "sum(increase(${local.requests},response_code_class=\"5xx\"}[15m]))"
  dashboards = {
    "Product Analytics" = merge(local.versions, {
      "Tool activity by family"   = "sum by (tool_family) (sum_over_time(${local.executions}}[1h]))"
      "Analysis completions"      = "sum by (analysis_kind) (sum_over_time(${local.prefix}analysis_completions{monitored_resource=\"global\"}[1h]))"
      "Plan stage counts"         = "sum by (stage) (sum_over_time(${local.prefix}plan_lifecycle{monitored_resource=\"global\"}[1h]))"
      "Reported verified renders" = "sum by (backend) (sum_over_time(${local.prefix}render_operations{monitored_resource=\"global\",phase=\"verified\",outcome=\"ok\"}[1h]))"
    })
    "MCP Reliability" = {
      "Tool outcomes"                 = "sum by (outcome) (sum_over_time(${local.executions}}[1h]))"
      "Connection failures by reason" = "sum by (reason) (sum_over_time(${local.prefix}native_connection_failures{monitored_resource=\"global\"}[1h]))"
      "Uncertain native operations"   = "sum by (phase) (sum_over_time(${local.prefix}native_operations{monitored_resource=\"global\",outcome=\"uncertain\"}[1h]))"
      "Tool durations over one second" = join(" + ", [for bin in range(8, 14) :
        "sum(sum_over_time(${local.prefix}mcp_tool_duration_bin_${bin}{monitored_resource=\"global\"}[1h]))"
      ])
    }
    "Release Health" = merge({
      "Ingestion requests in 15 minutes"      = local.traffic
      "Ingestion server errors in 15 minutes" = local.errors
      "Published executions"                  = "sum(sum_over_time(${local.executions}}[1h]))"
      }, local.trial == null ? {} : {
      "Reported failure fraction difference (${local.trial.candidate} minus ${local.trial.baseline})" = "${local.rates.candidate} - ${local.rates.baseline} and ${local.samples}"
    })
  }
  alerts = merge({
    ingestion = "(${local.errors} / ${local.traffic} > 0.05) and (${local.traffic} >= 100)"
    }, local.trial == null ? {} : {
    regression = "(${local.rates.candidate} > ${local.rates.baseline} + 0.10) and ${local.samples}"
  })
}

resource "google_monitoring_dashboard" "aggregate" {
  for_each = local.deploy_staging ? toset(keys(local.dashboards)) : toset([])
  project  = local.project_id
  dashboard_json = jsonencode({
    displayName = "Framekit synthetic | ${each.key}"
    gridLayout = {
      columns = "2"
      widgets = [for title, query in local.dashboards[each.key] : {
        title = title
        xyChart = {
          dataSets = [{
            timeSeriesQuery = { prometheusQuery = query }
            plotType        = "LINE"
          }]
        }
      }]
    }
  })
  depends_on = [google_project_service.telemetry]
}

resource "google_monitoring_alert_policy" "health" {
  for_each              = local.deploy_staging && length(var.notification_channels) > 0 ? local.alerts : {}
  project               = local.project_id
  display_name          = "Framekit synthetic ${each.key}"
  combiner              = "OR"
  enabled               = true
  notification_channels = var.notification_channels
  conditions {
    display_name = "Sustained synthetic ${each.key}"
    condition_prometheus_query_language {
      query               = each.value
      duration            = "300s"
      evaluation_interval = "60s"
    }
  }
  depends_on = [google_project_service.telemetry]
}
