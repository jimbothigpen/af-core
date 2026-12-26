/** @type {import('tailwindcss').Config} */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afPreset } from '@agent-fabric/core/tailwind';

const coreUiDir = dirname(fileURLToPath(import.meta.resolve('@agent-fabric/core/ui')));

const config = {
  content: [
    './src/**/*.{ts,tsx}',
    // Allow `@agent-fabric/core/ui` classes to be purged correctly in both workspace and standalone installs.
    join(coreUiDir, '**/*.js'),
  ],
  darkMode: ['class', '[data-theme="dark"]'],
  presets: [afPreset],
};

export default config;
