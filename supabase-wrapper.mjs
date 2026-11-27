import { spawn } from 'child_process';
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'linux' });
const args = process.argv.slice(2);
// Use the explicit path to the linux-arm64 binary
const cliPath = './node_modules/@supabase/cli-linux-arm64/bin/supabase';
const child = spawn(cliPath, args, { stdio: 'inherit', env: process.env });
child.on('exit', (code) => process.exit(code));
