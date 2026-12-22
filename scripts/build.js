#!/usr/bin/env node
import { execSync } from 'child_process';
import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const distDir = path.join(rootDir, 'dist');

console.log('Cleaning dist directory...');
if (fs.existsSync(distDir)) {
  fs.removeSync(distDir);
}

console.log('Building frontend...');
execSync('npx vite build', { cwd: rootDir, stdio: 'inherit' });

console.log('Copying static assets...');
if (fs.existsSync(publicDir)) {
  fs.copySync(publicDir, distDir, { overwrite: false });
  console.log('Copied all static assets');
}

// Vue frontend stays as the admin shell (/admin); Beszel React port is the
// public 1:1 frontend (dashboard.html served for all other paths).
const indexHtmlPath = path.join(distDir, 'index.html');
if (fs.existsSync(indexHtmlPath)) {
  fs.renameSync(indexHtmlPath, path.join(distDir, 'vue.html'));
  console.log('Renamed Vue index.html → vue.html');
}
const beszelDir = path.join(rootDir, 'beszel-ui');
console.log('Building Beszel frontend...');
if (!fs.existsSync(path.join(beszelDir, 'node_modules'))) {
  execSync('npm ci --no-audit --no-fund', { cwd: beszelDir, stdio: 'inherit' });
}
execSync('npx lingui compile && npx vite build', { cwd: beszelDir, stdio: 'inherit' });
fs.copySync(path.join(beszelDir, 'dist'), distDir, { overwrite: true });
fs.renameSync(path.join(distDir, 'index.html'), path.join(distDir, 'dashboard.html'));
console.log('Beszel index.html → dashboard.html');

console.log('Build complete!');
