"""FastAPI's native OpenTelemetry instrumentation must stay off in every app (no-cloud promise)."""

def _assert_off(app):
    assert not app._native_telemetry.enabled()
    assert app._telemetry["auto_configure"] is False
    assert not any(app._telemetry[k] for k in ("tracing", "metrics", "logs", "operation_spans"))


def test_main_app_telemetry_off(monkeypatch):
    monkeypatch.setenv("FASTAPI_OTEL_AUTO_CONFIGURE", "true")
    import app as app_module  # built at import; explicit config means env/defaults cannot matter
    _assert_off(app_module.app)


def test_v1_app_telemetry_off(monkeypatch):
    monkeypatch.setenv("FASTAPI_OTEL_AUTO_CONFIGURE", "true")
    from routers.api_v1 import build_v1_app
    _assert_off(build_v1_app())
