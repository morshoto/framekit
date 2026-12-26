"""Run the planned Cloud Monitoring expressions against synthetic hourly gauges."""
import json
import subprocess
import tempfile
from pathlib import Path
from shutil import which

if not which("promtool"):
    raise SystemExit("Install promtool 3.5 before running the synthetic fixtures.")

cloud = Path(__file__).resolve().parents[1]
result = subprocess.run(
    ["terraform", "test", "-filter=tests/monitoring.tftest.hcl", "-verbose", "-json"],
    cwd=cloud, check=True, capture_output=True, text=True,
)
plan = next(event["test_plan"] for event in map(json.loads, result.stdout.splitlines())
            if event["type"] == "test_plan" and event["@testrun"] == "release_rehearsal")
resources = plan["resource_changes"]
queries = {}
for resource in resources:
    values = resource["change"]["after"]
    if resource["type"] == "google_monitoring_dashboard":
        dashboard = json.loads(values["dashboard_json"])
        for widget in dashboard["gridLayout"]["widgets"]:
            queries[widget["title"]] = widget["xyChart"]["dataSets"][0]["timeSeriesQuery"]["prometheusQuery"]
    if resource["type"] == "google_monitoring_alert_policy":
        queries[resource["index"]] = values["conditions"][0]["condition_prometheus_query_language"][0]["query"]

prefix = "custom_googleapis_com:framekit_synthetic_v1_framekit_"
labels = 'monitored_resource="global",tool_family="headless",editor_mode="headless"'

def trial(ok, failed, expected, at="4h5m"):
    # Hourly end timestamps 02:00 and 03:00. No traffic after publication.
    series = [
        {"series": f'{prefix}mcp_tool_executions{{{labels},outcome="{outcome}"}}',
         "values": "_ _ " + samples}
        for outcome, samples in [("ok", ok), ("failed", failed)]
    ]
    return {"interval": "1h", "input_series": series, "promql_expr_test": [
        {"expr": queries["regression"], "eval_time": at,
         "exp_samples": [{"labels": "{}", "value": 0.5}] if expected else []}
    ]}

tests = [
    trial("80 50", "20 50", True),
    trial("79 50", "20 50", False),
    trial("80 49", "20 50", False),
    trial("80 80", "20 20", False),
    trial("80 50", "_ 50", False),
    trial("80 50", "20 50", False, "5h"),
]
# Test the displayed values, including phase and outcome filters.
def sample(title, value, labels="{}"):
    return {"expr": queries[title], "eval_time": "4h5m",
            "exp_samples": [{"labels": labels, "value": value}]}


def gauge(name, attributes, value):
    return {"series": f'{prefix}{name}{{monitored_resource="global",{attributes}}}',
            "values": f"_ _ _ _ {value}"}


tests[0]["promql_expr_test"].extend([
    sample("Assigned baseline 0.3.4 executions", 100),
    sample("Assigned candidate 0.3.5 executions", 100),
    sample("Reported failure fraction difference (0.3.5 minus 0.3.4)", 0.3),
])
tests.append({
    "interval": "1h",
    "input_series": [
        gauge("mcp_tool_executions", 'tool_family="headless",outcome="ok",editor_mode="headless"', 42),
        gauge("analysis_completions", 'analysis_kind="other",outcome="ok"', 23),
        gauge("plan_lifecycle", 'stage="approved",outcome="ok"', 24),
        gauge("render_operations", 'backend="fixture",phase="verified",outcome="ok"', 25),
        gauge("render_operations", 'backend="fixture",phase="completed",outcome="ok"', 28),
        gauge("render_operations", 'backend="fixture",phase="verified",outcome="failed"', 29),
        gauge("native_connection_failures", 'reason="other"', 26),
        gauge("native_operations", 'phase="attempted",outcome="uncertain"', 27),
        *[gauge(f"mcp_tool_duration_bin_{i}", 'tool_family="headless",outcome="ok"', i)
          for i in range(14)],
    ],
    "promql_expr_test": [
        sample("Tool activity by family", 42, '{tool_family="headless"}'),
        sample("Tool outcomes", 42, '{outcome="ok"}'),
        sample("Published executions", 42),
        sample("Analysis completions", 23, '{analysis_kind="other"}'),
        sample("Plan stage counts", 24, '{stage="approved"}'),
        sample("Reported verified renders", 25, '{backend="fixture"}'),
        sample("Connection failures by reason", 26, '{reason="other"}'),
        sample("Uncertain native operations", 27, '{phase="attempted"}'),
        sample("Tool durations over one second", 63),
    ],
})

for successes, errors, fires in [(90, 10, True), (89, 10, False), (95, 5, False)]:
    requests = 'run_googleapis_com:request_count{monitored_resource="cloud_run_revision",service_name="framekit-telemetry-staging",'
    tests.append({
        "interval": "5m",
        "input_series": [
            {"series": requests + 'response_code_class="' + code + '"}',
             "values": f"0 0 {count} {count}"}
            for code, count in [("2xx", successes), ("5xx", errors)]
        ],
        "promql_expr_test": [{
            "expr": queries["ingestion"], "eval_time": "15m",
            "exp_samples": [{"labels": "{}", "value": 0.1}] if fires else [],
        }],
    })

# Exercise every chart, including all histogram selectors, against a quiet hour.
tests.append({"promql_expr_test": [
    {"expr": query, "eval_time": "6h", "exp_samples": []} for query in queries.values()
]})
with tempfile.TemporaryDirectory() as directory:
    fixture = Path(directory) / "monitoring.yml"
    fixture.write_text(json.dumps({"tests": tests}))
    subprocess.run(["promtool", "test", "rules", str(fixture)], check=True)
