/** @type {import('tailwindcss').Config} */
import { afPreset } from '@agent-fabric/core/tailwind';

const config = {
  content: [
    './src/**/*.{ts,tsx}',
    // Allow `@agent-fabric/core/ui` classes to be purged correctly.
    './node_modules/@agent-fabric/core/dist/ui/**/*.js',
  ],
  darkMode: ['class', '[data-theme="dark"]'],
  presets: [afPreset],
};

export default config;
