#!/usr/bin/env node
import { main } from './cli.js';

const code = await main(process.argv.slice(2), process.env, {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
});
if (code !== null) process.exitCode = code;
