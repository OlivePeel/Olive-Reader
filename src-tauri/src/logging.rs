use chrono::Utc;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Copy)]
pub enum LogLevel {
    Info,
    Warn,
    Error,
}

impl LogLevel {
    fn as_str(self) -> &'static str {
        match self {
            LogLevel::Info => "INFO",
            LogLevel::Warn => "WARN",
            LogLevel::Error => "ERROR",
        }
    }
}

struct PortableLogger {
    logs_dir: PathBuf,
    guard: Mutex<()>,
}

static LOGGER: OnceLock<PortableLogger> = OnceLock::new();

/// Initialize daily file logging inside `<PortableRoot>/data/logs/`.
/// Never writes to OS log directories or `%APPDATA%`.
pub fn init(logs_dir: PathBuf) {
    let _ = fs::create_dir_all(&logs_dir);
    let _ = LOGGER.set(PortableLogger {
        logs_dir,
        guard: Mutex::new(()),
    });
}

pub fn log(level: LogLevel, message: &str) {
    let now = Utc::now();
    let line = format!(
        "[{}] [{}] {}\n",
        now.format("%Y-%m-%dT%H:%M:%S%.3fZ"),
        level.as_str(),
        message
    );

    if cfg!(debug_assertions) {
        let _ = std::io::stderr().write_all(line.as_bytes());
    }

    if let Some(logger) = LOGGER.get() {
        let _lock = logger.guard.lock().unwrap_or_else(|e| e.into_inner());
        let file_name = format!("olivereader-{}.log", now.format("%Y-%m-%d"));
        let log_path = logger.logs_dir.join(file_name);
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
            let _ = file.write_all(line.as_bytes());
        }
    }
}

pub fn info(message: &str) {
    log(LogLevel::Info, message);
}

pub fn warn(message: &str) {
    log(LogLevel::Warn, message);
}

pub fn error(message: &str) {
    log(LogLevel::Error, message);
}
