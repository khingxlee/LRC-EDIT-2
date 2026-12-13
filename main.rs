#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;

#[derive(serde::Serialize)]
struct LrcFile { path: String, name: String, dir: String, modified: u64 }

fn settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("settings.json"))
}

#[tauri::command]
fn load_settings(app: tauri::AppHandle) -> String {
    settings_path(&app).ok().and_then(|p| fs::read_to_string(p).ok()).unwrap_or_default()
}

#[tauri::command]
fn save_settings(app: tauri::AppHandle, json: String) -> Result<(), String> {
    fs::write(settings_path(&app)?, json).map_err(|e| e.to_string())
}

#[tauri::command]
fn default_lyrics_dir(app: tauri::AppHandle) -> String {
    let base = app.path().document_dir().unwrap_or_else(|_| PathBuf::from("."));
    base.join("Lyrics").to_string_lossy().to_string()
}

#[tauri::command]
fn ensure_dir(path: String) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|e| e.to_string())
}

fn walk(dir: &Path, out: &mut Vec<LrcFile>, depth: u32) {
    if depth > 12 { return; }
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() { walk(&p, out, depth + 1); continue; }
        let is_lrc = p.extension().map(|x| x.to_string_lossy().to_lowercase() == "lrc").unwrap_or(false);
        if !is_lrc { continue; }
        let modified = e.metadata().ok().and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
        out.push(LrcFile {
            path: p.to_string_lossy().to_string(),
            name: p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            dir: p.parent().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            modified,
        });
    }
}

#[tauri::command]
fn list_lrc(dir: String) -> Result<Vec<LrcFile>, String> {
    let d = PathBuf::from(&dir);
    if !d.is_dir() { return Err("Read location doesn't exist".into()); }
    let mut out = Vec::new();
    walk(&d, &mut out, 0);
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

#[tauri::command]
fn read_text(path: String) -> Result<String, String> {
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    let bytes = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) { bytes[3..].to_vec() } else { bytes };
    Ok(String::from_utf8_lossy(&bytes).to_string())
}

#[tauri::command]
fn write_text(path: String, contents: String) -> Result<(), String> {
    if let Some(parent) = Path::new(&path).parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
    fs::write(path, contents).map_err(|e| e.to_string())
}

#[tauri::command]
fn path_exists(path: String) -> bool { Path::new(&path).exists() }

#[tauri::command]
fn rename_file(from: String, to: String) -> Result<(), String> {
    if Path::new(&to).exists() { return Err("A file with that name already exists".into()); }
    fs::rename(from, to).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_files(paths: Vec<String>) -> Result<(), String> {
    let mut failed = 0;
    for p in paths { if fs::remove_file(p).is_err() { failed += 1; } }
    if failed > 0 { Err(format!("{} file(s) could not be deleted", failed)) } else { Ok(()) }
}

#[tauri::command]
fn launch_file() -> Option<String> {
    std::env::args().skip(1).find(|a| a.to_lowercase().ends_with(".lrc"))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            load_settings, save_settings, default_lyrics_dir, ensure_dir, list_lrc,
            read_text, write_text, path_exists, rename_file, delete_files, launch_file
        ])
        .run(tauri::generate_context!())
        .expect("error while running LRC Editor");
}
