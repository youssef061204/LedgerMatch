import { defineConfig, devices } from '@playwright/test';
const url=process.env.DEMO_URL;
// Tests the browser-only demo. Run `npm run demo:build` first, or set DEMO_URL to a published copy.
export default defineConfig({
  testDir:'./tests/demo',fullyParallel:true,workers:3,timeout:60_000,expect:{timeout:20_000},reporter:'list',
  use:{baseURL:url??'http://127.0.0.1:3390',...devices['Desktop Chrome'],channel:'chrome'},
  webServer:url?undefined:{command:'npx esbuild --servedir=dist --serve=127.0.0.1:3390',url:'http://127.0.0.1:3390',reuseExistingServer:true},
});
