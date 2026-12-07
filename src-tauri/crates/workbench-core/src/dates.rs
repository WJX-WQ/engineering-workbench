use chrono::{Datelike, Days, NaiveDate, Utc};
use chrono_tz::Asia::Shanghai;

pub(crate) fn real_date(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes
            .iter()
            .enumerate()
            .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
    {
        return false;
    }
    let year = value[..4].parse::<i32>().unwrap_or(0);
    year > 0
        && NaiveDate::from_ymd_opt(
            year,
            value[5..7].parse().unwrap_or(0),
            value[8..].parse().unwrap_or(0),
        )
        .is_some()
}
pub(crate) fn real_month(value: &str) -> bool {
    value.len() == 7 && real_date(&format!("{value}-01"))
}
pub(crate) fn today() -> String {
    Utc::now()
        .with_timezone(&Shanghai)
        .format("%Y-%m-%d")
        .to_string()
}
pub(crate) fn add_days(day: &str, amount: u64) -> String {
    let date = NaiveDate::parse_from_str(day, "%Y-%m-%d").expect("validated business date");
    match date.checked_add_days(Days::new(amount)) {
        Some(result) if result.year() <= 9999 => result.format("%Y-%m-%d").to_string(),
        _ => "9999-12-31".into(),
    }
}
