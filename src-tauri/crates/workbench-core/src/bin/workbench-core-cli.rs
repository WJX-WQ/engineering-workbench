//! Line-oriented JSON adapter for differential tests; diagnostics only go to stderr.
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Write},
    path::PathBuf,
};
use workbench_core::{Core, CoreError};
fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut db = None::<PathBuf>;
    let mut uploads = None::<PathBuf>;
    let mut today = None;
    let mut args = std::env::args().skip(1);
    while let Some(argument) = args.next() {
        let value = args.next().ok_or("each argument requires a value")?;
        match argument.as_str() {
            "--db" => db = Some(value.into()),
            "--uploads" => uploads = Some(value.into()),
            "--today" => today = Some(value),
            _ => return Err(format!("unknown argument: {argument}").into()),
        }
    }
    let mut core = Core::open(
        db.ok_or("--db is required")?,
        uploads.ok_or("--uploads is required")?,
        today,
    )?;
    let stdin = io::stdin();
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let (id, result) = match serde_json::from_str::<Value>(&line) {
            Ok(value) => {
                let id = value.get("id").cloned().unwrap_or(Value::Null);
                let result = if let (Some(method), Some(path)) = (
                    value.get("method").and_then(Value::as_str),
                    value.get("path").and_then(Value::as_str),
                ) {
                    core.request(method, path, value.get("body").cloned())
                } else {
                    Err(CoreError::new(400, "请求格式无效"))
                };
                (id, result)
            }
            Err(_) => (Value::Null, Err(CoreError::new(400, "请求格式无效"))),
        };
        let response = match result {
            Ok(data) => json!({"id":id,"ok":true,"data":data}),
            Err(error) => json!({"id":id,"ok":false,"error":error}),
        };
        serde_json::to_writer(&mut stdout, &response)?;
        writeln!(&mut stdout)?;
        stdout.flush()?;
    }
    Ok(())
}
