use rusqlite::Connection;
use serde_json::{json, Value};
use tempfile::TempDir;
use workbench_core::{Core, CoreError, SUPPORTED_SCHEMA_VERSION};

fn setup() -> (TempDir, Core) {
    let root = tempfile::tempdir().unwrap();
    let core = Core::open(":memory:", root.path().join("uploads"), None).unwrap();
    (root, core)
}
fn call(core: &mut Core, method: &str, path: &str, body: Option<Value>) -> Value {
    core.request(method, path, body)
        .unwrap_or_else(|error| panic!("{method} {path}: {error:?}"))
}
fn invalid(core: &mut Core, method: &str, path: &str, body: Option<Value>) -> CoreError {
    let error = core.request(method, path, body).unwrap_err();
    assert_eq!(error.status, 400, "{method} {path}: {error:?}");
    error
}
fn project(core: &mut Core, name: &str) -> i64 {
    call(core, "POST", "/projects", Some(json!({"name":name})))["id"]
        .as_i64()
        .unwrap()
}
fn create(core: &mut Core, title: &str, content: &str, project_id: Option<i64>) -> Value {
    call(
        core,
        "POST",
        "/memos",
        Some(json!({"title":title,"content":content,"project_id":project_id})),
    )
}
fn search(core: &mut Core, text: &str) -> Value {
    let query = form_urlencoded::Serializer::new(String::new())
        .append_pair("q", text)
        .finish();
    call(core, "GET", &format!("/memos?{query}"), None)
}

#[test]
fn memo_crud_normalizes_defaults_and_preserves_created_at() {
    let (_root, mut core) = setup();
    let empty = call(&mut core, "GET", "/memos", None);
    assert_eq!(empty, json!({"items":[],"total":0}));
    let default = call(
        &mut core,
        "POST",
        "/memos",
        Some(json!({"title":" \u{feff}工地备忘\u{3000} "})),
    );
    assert_eq!(default["title"], "工地备忘");
    assert_eq!(default["content"], "");
    assert_eq!(default["project_id"], Value::Null);
    assert_eq!(default["project_name"], Value::Null);
    assert_eq!(default.as_object().unwrap().len(), 7);
    let timestamp = default["created_at"].as_str().unwrap();
    assert!(timestamp.contains('T') && timestamp.ends_with('Z'));
    assert_eq!(default["updated_at"], default["created_at"]);
    let id = default["id"].as_i64().unwrap();
    let path = format!("/memos/{id}");
    assert_eq!(call(&mut core, "GET", &path, None), default);
    let p = project(&mut core, "现场工程");
    core.connection()
        .execute(
            "UPDATE memos SET updated_at='2000-01-01T00:00:00.000Z' WHERE id=?",
            [id],
        )
        .unwrap();
    let changed = call(
        &mut core,
        "PUT",
        &path,
        Some(json!({"title":" 新标题 ","content":"\n分行正文\n","project_id":p})),
    );
    assert_eq!(changed["title"], "新标题");
    assert_eq!(changed["content"], "分行正文");
    assert_eq!(changed["project_id"], p);
    assert_eq!(changed["project_name"], "现场工程");
    assert_eq!(changed["created_at"], default["created_at"]);
    assert_ne!(changed["updated_at"], "2000-01-01T00:00:00.000Z");
    call(
        &mut core,
        "PUT",
        &format!("/projects/{p}"),
        Some(json!({"name":"改名工程"})),
    );
    assert_eq!(
        call(&mut core, "GET", &path, None)["project_name"],
        "改名工程"
    );
    let cleared = call(&mut core, "PUT", &path, Some(json!({"title":"仅改标题"})));
    assert_eq!(cleared["content"], "");
    assert_eq!(cleared["project_id"], Value::Null);
    assert_eq!(cleared["project_name"], Value::Null);
    assert_eq!(call(&mut core, "DELETE", &path, None), Value::Null);
    for method in ["GET", "PUT", "DELETE"] {
        let error = core
            .request(
                method,
                &path,
                if method == "PUT" {
                    Some(json!({"title":"missing"}))
                } else {
                    None
                },
            )
            .unwrap_err();
        assert_eq!(error.status, 404);
        assert_eq!(error.error, "备忘录不存在");
    }
}

#[test]
fn memo_project_validation_is_atomic_and_deletion_sets_association_to_null() {
    let (_root, mut core) = setup();
    let invalid_project = invalid(
        &mut core,
        "POST",
        "/memos",
        Some(json!({"title":"不能创建","project_id":99})),
    );
    assert_eq!(invalid_project.error, "指定的项目不存在");
    assert_eq!(call(&mut core, "GET", "/memos", None)["total"], 0);
    let p = project(&mut core, "可删除工程");
    let memo = create(&mut core, "项目备忘", "必须保留", Some(p));
    let path = format!("/memos/{}", memo["id"]);
    let error = invalid(
        &mut core,
        "PUT",
        &path,
        Some(json!({"title":"不该写入","project_id":99})),
    );
    assert_eq!(error.error, "指定的项目不存在");
    assert_eq!(call(&mut core, "GET", &path, None), memo);
    call(&mut core, "DELETE", &format!("/projects/{p}"), None);
    let unlinked = call(&mut core, "GET", &path, None);
    assert_eq!(unlinked["title"], memo["title"]);
    assert_eq!(unlinked["content"], memo["content"]);
    assert_eq!(unlinked["project_id"], Value::Null);
    assert_eq!(unlinked["project_name"], Value::Null);
    assert_eq!(
        call(&mut core, "GET", &format!("/memos?project_id={p}"), None)["total"],
        0
    );
    assert_eq!(call(&mut core, "GET", "/memos", None)["total"], 1);
}

#[test]
fn memo_search_is_literal_across_title_content_and_project_with_combined_filters() {
    let (_root, mut core) = setup();
    let p = project(&mut core, "ALPHA_%工程");
    let other = project(&mut core, "乙工程");
    let first = create(&mut core, "排查Case_%\\", "安全检查", None);
    let second = create(&mut core, "普通标题", "记录CASE_%\\细节", Some(other));
    let third = create(&mut core, "项目关联", "一般正文", Some(p));
    assert_eq!(search(&mut core, " case_%\\ ")["total"], 2);
    assert_eq!(search(&mut core, "alpha_%")["items"], json!([third]));
    assert_eq!(search(&mut core, "%")["total"], 3);
    assert_eq!(search(&mut core, "不存在")["total"], 0);
    assert_eq!(search(&mut core, "   ")["total"], 3);
    let filtered = call(
        &mut core,
        "GET",
        &format!("/memos?q=case&project_id={other}"),
        None,
    );
    assert_eq!(filtered["items"], json!([second]));
    assert_eq!(
        call(
            &mut core,
            "GET",
            &format!("/memos?q=case&project_id={p}"),
            None
        )["total"],
        0
    );
    assert_eq!(first["project_name"], Value::Null);
}

#[test]
fn memo_pagination_uses_updated_timestamp_and_id_with_twenty_row_default() {
    let (_root, mut core) = setup();
    for index in 1..=23 {
        create(&mut core, &format!("memo {index}"), "", None);
    }
    core.connection().execute_batch("UPDATE memos SET updated_at='2026-01-01T00:00:00.000Z'; UPDATE memos SET updated_at='2026-02-01T00:00:00.000Z' WHERE id=2;").unwrap();
    let default = call(&mut core, "GET", "/memos", None);
    assert_eq!(default["total"], 23);
    let items = default["items"].as_array().unwrap();
    assert_eq!(items.len(), 20);
    assert_eq!(items[0]["id"], 2);
    assert_eq!(items[1]["id"], 23);
    let second = call(&mut core, "GET", "/memos?page=2", None);
    assert_eq!(second["total"], 23);
    assert_eq!(
        second["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        vec![4, 3, 1]
    );
    assert_eq!(
        call(&mut core, "GET", "/memos?page_size=100", None)["items"]
            .as_array()
            .unwrap()
            .len(),
        23
    );
    assert!(call(&mut core, "GET", "/memos?page=999", None)["items"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[test]
fn memo_body_and_query_validation_are_strict_and_count_utf16_code_units() {
    let (_root, mut core) = setup();
    for body in [
        json!({}),
        json!({"title":null}),
        json!({"title":3}),
        json!({"title":" \n "}),
        json!({"title":"x".repeat(121)}),
        json!({"title":"😀".repeat(61)}),
        json!({"title":"x","content":null}),
        json!({"title":"x","content":true}),
        json!({"title":"x","content":"x".repeat(10001)}),
        json!({"title":"x","project_id":"1"}),
        json!({"title":"x","project_id":0}),
        json!({"title":"x","project_id":-1}),
        json!({"title":"x","project_id":1.5}),
        json!({"title":"x","project_id":9007199254740992i64}),
        json!({"title":"x","unknown":"no"}),
        json!([]),
    ] {
        let error = invalid(&mut core, "POST", "/memos", Some(body.clone()));
        assert_eq!(error.error, "请求参数无效");
        assert!(error
            .details
            .unwrap()
            .as_array()
            .is_some_and(|v| !v.is_empty()));
        invalid(&mut core, "PUT", "/memos/1", Some(body));
    }
    let missing = invalid(&mut core, "POST", "/memos", None);
    assert_eq!(missing.details.unwrap()[0]["path"], "");
    let accepted = call(
        &mut core,
        "POST",
        "/memos",
        Some(json!({"title":"😀".repeat(60),"content":"x".repeat(10000),"project_id":null})),
    );
    assert_eq!(accepted["content"].as_str().unwrap().len(), 10000);
    for query in [
        "project_id=0",
        "project_id=01",
        "project_id=-1",
        "project_id=1.5",
        "project_id=null",
        "project_id=9007199254740992",
        "page=0",
        "page=01",
        "page_size=0",
        "page_size=101",
        "q=x&q=y",
        "project_id=1&project_id=2",
        "page=1&page=2",
        "extra=x",
        "page_size=100&page=9007199254740991",
    ] {
        invalid(&mut core, "GET", &format!("/memos?{query}"), None);
    }
    let too_long = format!("/memos?q={}", "x".repeat(101));
    let error = invalid(&mut core, "GET", &too_long, None);
    assert_eq!(
        error.details.unwrap(),
        json!([{"path":"q","message":"Too big: expected string to have <=100 characters"}])
    );
    assert_eq!(search(&mut core, &"x".repeat(100))["total"], 1);
    invalid(&mut core, "GET", "/memos/not-an-id", None);
    assert_eq!(call(&mut core, "GET", "/memos", None)["total"], 1);
}

#[test]
fn schema_three_memos_persist_and_sql_constraints_and_indexes_are_present() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("isolated.sqlite");
    let uploads = root.path().join("uploads");
    let original = {
        let mut core = Core::open(&path, &uploads, None).unwrap();
        assert_eq!(
            core.connection()
                .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            SUPPORTED_SCHEMA_VERSION
        );
        let p = project(&mut core, "持久工程");
        let memo = create(&mut core, "持久备忘", "正文\n第二行", Some(p));
        for sql in [
            "INSERT INTO memos(title) VALUES('')",
            "INSERT INTO memos(title) VALUES('   ')",
            "INSERT INTO memos(title) VALUES(NULL)",
            "INSERT INTO memos(title,project_id) VALUES('bad',999)",
        ] {
            assert!(core.connection().execute_batch(sql).is_err(), "{sql}");
        }
        assert!(core
            .connection()
            .execute(
                "INSERT INTO memos(title,content) VALUES('bad',?)",
                ["x".repeat(10001)]
            )
            .is_err());
        assert!(core
            .connection()
            .execute("INSERT INTO memos(title) VALUES(?)", ["x".repeat(121)])
            .is_err());
        let indexes: i64 = core.connection().query_row("SELECT count(*) FROM sqlite_master WHERE type='index' AND name IN ('idx_memos_updated','idx_memos_project_updated')", [], |r| r.get(0)).unwrap();
        assert_eq!(indexes, 2);
        memo
    };
    let mut reopened = Core::open(&path, &uploads, None).unwrap();
    assert_eq!(call(&mut reopened, "GET", "/memos/1", None), original);
    assert_eq!(create(&mut reopened, "第二条", "", None)["id"], 2);
}

#[test]
fn version_one_and_two_upgrade_additively_and_preserve_existing_financial_rows() {
    for version in [1, 2] {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("upgrade.sqlite");
        let uploads = root.path().join("uploads");
        {
            let mut core = Core::open(&path, &uploads, None).unwrap();
            let p = project(&mut core, "升级前工程");
            call(
                &mut core,
                "POST",
                "/transactions",
                Some(
                    json!({"date":"2026-12-06","type":"expense","amount":12345,"category":"其他","project_id":p}),
                ),
            );
            let s = call(
                &mut core,
                "POST",
                "/suppliers",
                Some(json!({"name":"升级前供应商"})),
            );
            if version == 2 {
                call(
                    &mut core,
                    "POST",
                    "/material-prices",
                    Some(
                        json!({"supplier_id":s["id"],"material_name":"钢材","unit":"吨","unit_price":33300,"quote_date":"2026-12-06"}),
                    ),
                );
            } else {
                core.connection()
                    .execute_batch("DROP TABLE material_prices;")
                    .unwrap();
            }
            core.connection()
                .execute_batch(&format!("DROP TABLE memos; PRAGMA user_version={version};"))
                .unwrap();
        }
        let mut upgraded = Core::open(&path, &uploads, None).unwrap();
        assert_eq!(
            upgraded
                .connection()
                .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            SUPPORTED_SCHEMA_VERSION
        );
        assert_eq!(
            call(&mut upgraded, "GET", "/transactions", None)["summary"]["expense"],
            12345
        );
        assert_eq!(
            call(&mut upgraded, "GET", "/material-prices", None)["total"],
            if version == 2 { 1 } else { 0 }
        );
        assert_eq!(
            call(&mut upgraded, "GET", "/memos", None),
            json!({"items":[],"total":0})
        );
        assert_eq!(
            create(&mut upgraded, "升级后首条", "", Some(1))["project_name"],
            "升级前工程"
        );
    }
}

#[test]
fn future_version_is_rejected_before_wal_schema_or_upload_directory_mutations() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("future.sqlite");
    let uploads = root.path().join("must-not-be-created");
    let connection = Connection::open(&path).unwrap();
    connection.execute_batch(&format!("PRAGMA journal_mode=DELETE; CREATE TABLE future_data(value TEXT); INSERT INTO future_data VALUES('preserve'); PRAGMA user_version={};", SUPPORTED_SCHEMA_VERSION + 1)).unwrap();
    drop(connection);
    let original = std::fs::read(&path).unwrap();
    let error = Core::open(&path, &uploads, None).err().unwrap();
    assert_eq!(error.status, 409);
    assert!(error.error.contains(&format!("schema {SUPPORTED_SCHEMA_VERSION}")));
    assert_eq!(std::fs::read(&path).unwrap(), original);
    assert!(!uploads.exists());
    assert!(!root.path().join("future.sqlite-wal").exists());
    assert!(!root.path().join("future.sqlite-shm").exists());
}
