from __future__ import annotations


import pytest
from alembic import command
from alembic.runtime.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, inspect

from app.infra.db.database import build_database_runtime, resolve_database_url
import app.infra.db.schema_runtime as schema_runtime
from app.infra.db.schema import Base
from config.settings import AppSettings


ALEMBIC_VERSION_NUM_LIMIT = 32


@pytest.fixture
def isolated_db(monkeypatch, tmp_path):
    engines = []
    runtimes = []

    def activate(name: str):
        path = tmp_path / name
        url = f"sqlite:///{path.as_posix()}"
        engine = create_engine(url, connect_args={"check_same_thread": False})
        engines.append(engine)
        runtime = build_database_runtime(AppSettings(DATABASE_URL=url))
        runtime.dispose()
        runtime.engine = engine
        runtime.session_factory.configure(bind=engine)
        runtimes.append(runtime)
        schema_runtime._prepared_urls.clear()
        return path, engine, runtime

    yield activate

    schema_runtime._prepared_urls.clear()
    for runtime in runtimes:
        runtime.dispose()
    for engine in engines:
        engine.dispose()


def test_prepare_db_initializes_empty_sqlite(isolated_db):
    _, engine, runtime = isolated_db("empty.db")
    schema_runtime.prepare_db(runtime)

    inspector = inspect(engine)
    table_names = set(inspector.get_table_names())
    assert {table.name for table in Base.metadata.sorted_tables}.issubset(table_names)
    assert "backtest_runs" not in table_names
    assert "factor_datasets" not in table_names

    with engine.connect() as connection:
        current = MigrationContext.configure(connection).get_current_revision()
    expected = ScriptDirectory.from_config(schema_runtime._alembic_config(runtime.database_url)).get_current_head()
    assert current == expected
    schema_runtime.verify_database_schema(runtime)


def test_alembic_revision_ids_fit_version_table():
    script = ScriptDirectory.from_config(schema_runtime._alembic_config("sqlite:///:memory:"))

    too_long = [
        revision.revision
        for revision in script.walk_revisions()
        if len(revision.revision) > ALEMBIC_VERSION_NUM_LIMIT
    ]

    assert too_long == []


def test_prepare_db_drops_archived_research_tables_from_previous_head(isolated_db):
    _, engine, runtime = isolated_db("previous_head.db")
    alembic_config = schema_runtime._alembic_config(runtime.database_url)
    command.upgrade(alembic_config, "006_backtest_preview_artifacts")
    schema_runtime._prepared_urls.clear()

    before_tables = set(inspect(engine).get_table_names())
    assert "backtest_runs" in before_tables
    assert "factor_datasets" in before_tables

    schema_runtime.prepare_db(runtime)

    table_names = set(inspect(engine).get_table_names())
    assert "backtest_runs" not in table_names
    assert "factor_datasets" not in table_names
    schema_runtime.verify_database_schema(runtime)


def test_prepare_db_rejects_unmanaged_nonempty_schema(isolated_db):
    _, engine, runtime = isolated_db("unmanaged.db")
    with engine.begin() as connection:
        connection.exec_driver_sql("CREATE TABLE unmanaged_table (id INTEGER)")

    with pytest.raises(RuntimeError, match="未纳入 Alembic 管理"):
        schema_runtime.prepare_db(runtime)


def test_verify_database_schema_rejects_stamped_but_incomplete_schema(isolated_db):
    _, engine, runtime = isolated_db("bad_stamp.db")
    head = ScriptDirectory.from_config(schema_runtime._alembic_config(runtime.database_url)).get_current_head()
    with engine.begin() as connection:
        connection.exec_driver_sql(
            "CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL)"
        )
        connection.exec_driver_sql(
            f"INSERT INTO alembic_version VALUES ('{head}')"
        )
        for table in Base.metadata.sorted_tables:
            connection.exec_driver_sql(f"CREATE TABLE {table.name} (id INTEGER)")

    with pytest.raises(RuntimeError, match="数据库结构与当前模型不一致"):
        schema_runtime.verify_database_schema(runtime)


def test_database_resolution_requires_database_url():
    with pytest.raises(RuntimeError, match="DATABASE_URL"):
        resolve_database_url(AppSettings(DATABASE_URL=""))

    explicit_url = "postgresql://postgres@localhost:5432/opentrading"
    database_url, source = resolve_database_url(AppSettings(DATABASE_URL=explicit_url))
    assert database_url == explicit_url
    assert source == "settings"


@pytest.mark.parametrize("url", ["sqlite:///:memory:", "postgresql://sample:demo%40example%25@localhost/example"])
def test_migration_urls_are_preserved_in_embedded_and_standalone_modes(monkeypatch, url):
    import runpy
    from pathlib import Path
    from contextlib import nullcontext
    from alembic import context
    from alembic.config import Config
    from config import settings

    embedded = schema_runtime._alembic_config(url)
    assert embedded.get_main_option("sqlalchemy.url") == url
    assert embedded.get_section(embedded.config_ini_section)["sqlalchemy.url"] == url
    standalone = Config()
    seen = {}
    monkeypatch.setattr(settings, "DATABASE_URL", url)
    monkeypatch.setattr(context, "config", standalone, raising=False)
    monkeypatch.setattr(context, "is_offline_mode", lambda: True)
    monkeypatch.setattr(context, "configure", lambda **kw: seen.update(kw))
    monkeypatch.setattr(context, "begin_transaction", nullcontext)
    monkeypatch.setattr(context, "run_migrations", lambda: None)
    runpy.run_path(str(Path(__file__).parents[1] / "alembic" / "env.py"))
    assert seen["url"] == url
    assert standalone.get_section(standalone.config_ini_section)["sqlalchemy.url"] == url


@pytest.mark.parametrize("argv,code", [(["--help"], 0), (["--unknown"], 2)])
def test_maintenance_help_and_invalid_args_have_no_side_effects(monkeypatch, argv, code):
    from scripts import prepare_db, sync_alphapilot

    def unexpected(*args, **kwargs):
        pytest.fail("side effect before argument validation")

    monkeypatch.setattr(prepare_db, "build_database_runtime", unexpected)
    monkeypatch.setattr(sync_alphapilot, "lock", unexpected)
    monkeypatch.setattr(sync_alphapilot, "mirror", unexpected)
    for script in (prepare_db, sync_alphapilot):
        with pytest.raises(SystemExit) as exc:
            script.main(argv)
        assert exc.value.code == code
