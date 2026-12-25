// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
  // `sleap-mcp`: AI agents run this binary as their stdio MCP helper (see mcp_shim.rs).
  let args: Vec<String> = std::env::args().collect();
  if app_lib::mcp_shim::is_shim_invocation(&args) {
    app_lib::mcp_shim::run_stdio();
    return;
  }
  app_lib::run();
}
