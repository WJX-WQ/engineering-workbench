use serde_json::{json, Value};
use std::time::Instant;
use tempfile::TempDir;
use workbench_core::Core;

const TODAY: &str = "2026-12-07";

fn setup() -> (TempDir, Core) {
    let directory = tempfile::tempdir().unwrap();
    let core = Core::open(
        directory.path().join("fixture.sqlite"),
        directory.path().join("uploads"),
        Some(TODAY.into()),
    )
    .unwrap();
    (directory, core)
}

fn get(core: &mut Core, path: &str) -> Value {
    core.request("GET", path, None)
        .unwrap_or_else(|error| panic!("GET {path}: {error:?}"))
}

/// Manual release-mode benchmark. All data lives in a new temporary directory;
/// timing covers Core::request only, excluding seeding, IPC and JSON encoding.
#[test]
#[ignore = "manual large-ledger benchmark; run with --release --ignored --nocapture"]
fn supplier_large_ledger_benchmark() {
    let (_directory, mut core) = setup();
    core.connection()
        .execute_batch(
            "BEGIN;
            INSERT INTO projects(id,name,created_at) VALUES(1,'隔离性能测试','2026-12-07T00:00:00Z');
            WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<400)
            INSERT INTO suppliers(id,name,category,status,is_favorite,created_at)
            SELECT x,printf('材料商%04d',x),CASE WHEN x%3=0 THEN '钢材,水泥' ELSE '钢材' END,
                CASE WHEN x%7=0 THEN 'paused' ELSE 'active' END,x%2,'2026-12-07T00:00:00Z' FROM n;
            WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<4000)
            INSERT INTO contracts(id,number,name,type,counterparty,amount,sign_date,start_date,end_date,project_id,supplier_id,created_at)
            SELECT x,printf('BENCH-%d',x),'隔离合同',CASE WHEN x%5=0 THEN 'lease' ELSE 'procurement' END,
                '测试材料商',500000+x,'2026-01-01','2026-01-01','2027-12-31',1,(x-1)%400+1,'2026-12-07T00:00:00Z' FROM n;
            WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<40000)
            INSERT INTO transactions(id,date,type,amount,category,project_id,contract_id,supplier_id,created_at)
            SELECT x,'2026-12-07',CASE WHEN x%7=0 THEN 'income' ELSE 'expense' END,1000+x%500,'材料款',1,
                (x-1)%4000+1,CASE WHEN x%3=0 THEN NULL ELSE (x+17)%400+1 END,'2026-12-07T00:00:00Z' FROM n;
            COMMIT;",
        )
        .unwrap();

    let mut measurements = Vec::new();
    let mut responses = serde_json::Map::new();
    for path in ["/suppliers", "/dashboard", "/suppliers?q=材料商0001"] {
        let expected = get(&mut core, path); // Warm up the connection and page cache.
        let mut samples_ms = Vec::new();
        for _ in 0..9 {
            let began = Instant::now();
            let actual = get(&mut core, path);
            samples_ms.push(began.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(actual, expected, "repeated reads must preserve every field");
        }
        let mut sorted = samples_ms.clone();
        sorted.sort_by(f64::total_cmp);
        measurements.push(json!({
            "path": path, "median_ms": sorted[4], "min_ms": sorted[0],
            "max_ms": sorted[8], "samples_ms": samples_ms,
        }));
        responses.insert(path.into(), expected);
    }
    let report = json!({
        "fixture": {"suppliers":400,"contracts":4000,"transactions":40000,"payment_nodes":0},
        "release_mode": !cfg!(debug_assertions), "repetitions": 9,
        "scope": "Core::request; warm page cache; excludes IPC, rendering and JSON encoding",
        "measurements": measurements, "responses": responses,
    });
    println!(
        "{}",
        serde_json::to_string(&report["measurements"]).unwrap()
    );
    if let Some(output) = std::env::var_os("WORKBENCH_SUPPLIER_BENCHMARK_OUTPUT") {
        let output = std::path::PathBuf::from(output);
        if let Some(parent) = output.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(output, serde_json::to_vec_pretty(&report).unwrap()).unwrap();
    }
}
