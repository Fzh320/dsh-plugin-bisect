#!/usr/bin/env node
import { main } from '../src/guard-cli.mjs';

const code = await main(process.argv.slice(2));
process.exitCode = code;
