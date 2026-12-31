import {writeFile} from 'node:fs/promises';
const key=process.env.FIREBASE_WEB_API_KEY;
if(!key)throw Error('FIREBASE_WEB_API_KEY is required for deployment');
await writeFile('config.js','export const firebaseConfig = '+JSON.stringify({apiKey:key,authDomain:'leadhunter-ai-8ac33.firebaseapp.com',projectId:'leadhunter-ai-8ac33'})+';\n');
