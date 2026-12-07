use serde_json::Value;
use workbench_core::Core;
#[test]
fn validation_details_match_original_zod_fixture_cases() {
    let fixtures: Vec<Value> =
        serde_json::from_str(include_str!("validation-fixtures.json")).unwrap();
    let directory = tempfile::tempdir().unwrap();
    let mut core = Core::open(":memory:", directory.path(), Some("2026-12-02".into())).unwrap();
    let mut mismatches = Vec::new();
    for fixture in fixtures {
        let method = fixture["method"].as_str().unwrap();
        let path = fixture["path"].as_str().unwrap();
        let error = core
            .request(method, path, fixture.get("body").cloned())
            .unwrap_err();
        assert_eq!(error.status, 400, "{method} {path}");
        if error.error != fixture["expected"]["error"]
            || error.details.as_ref() != fixture["expected"].get("details")
        {
            mismatches.push(format!(
                "{method} {path} body={}\nexpected={}\nactual={}",
                fixture.get("body").unwrap_or(&Value::Null),
                fixture["expected"],
                serde_json::to_value(error).unwrap()
            ));
        }
    }
    assert!(
        mismatches.is_empty(),
        "{} validation mismatches:\n{}",
        mismatches.len(),
        mismatches.join("\n\n")
    );
}
