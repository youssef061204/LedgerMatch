import { defineConfig } from 'vitest/config';
import dotenv from 'dotenv';
dotenv.config({path:'.env',quiet:true});
export default defineConfig({test:{environment:'node',fileParallelism:false,exclude:['**/node_modules/**','**/.local/**'],testTimeout:60000,hookTimeout:60000}});
