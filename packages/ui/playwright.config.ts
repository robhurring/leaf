import { defineConfig, devices } from '@playwright/test';

// Each browser gets a leaf server and a config dir of its own: the browsers run at once, and
// saved settings (a closed sidebar, a theme, numbering) belong to a server, so on a shared one
// a test in one browser would change the page under a test in another.
const browsers = [
  { name: 'chromium', device: 'Desktop Chrome', port: 4599 },
  { name: 'webkit', device: 'Desktop Safari', port: 4600 },
  { name: 'firefox', device: 'Desktop Firefox', port: 4601 },
] as const;

const bin = process.env.LEAF_BIN ?? '../../target/release/leaf';

// Runs the built app through the real leaf server on the docs/examples folder.
export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  retries: 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: { headless: true },
  // The UI runs in the app's WebKit webview and, as the share viewer, in any browser.
  projects: browsers.map((b) => ({
    name: b.name,
    use: { ...devices[b.device], baseURL: `http://127.0.0.1:${b.port}` },
  })),
  webServer: browsers.map((b) => {
    // A scratch config dir, clean each run: the sticky-settings test assumes defaults and
    // never touches the real preferences file.
    const config = `../../.superpowers/e2e-config/${b.name}`;
    return {
      // The leaf binary under test; `just test` passes the release build.
      command: `rm -rf ${config} && ${bin} serve ../../docs/examples --port ${b.port} --host 127.0.0.1`,
      url: `http://127.0.0.1:${b.port}/healthz`,
      reuseExistingServer: false,
      env: { LEAF_STATIC_DIR: 'dist/app', LOG_LEVEL: 'warn', LEAF_CONFIG_DIR: config },
      timeout: 20_000,
    };
  }),
});
