import chromium from '@sparticuz/chromium'
import {chromium as engine} from 'playwright-core'
export const browser=await engine.launch({executablePath:await chromium.executablePath(),args:chromium.args.filter(x=>x!=='--single-process')})
