import {execFileSync} from 'node:child_process';
import {chmodSync,copyFileSync,readFileSync,writeFileSync,lstatSync,mkdirSync,mkdtempSync,renameSync,realpathSync,rmSync,utimesSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';

const root=fileURLToPath(new URL('../',import.meta.url));
const webFiles=[
  'aws/index.mjs','aws/staging.mjs','aws/push-vendor.cjs',
  ...['analysis','analysis-jobs','auth','budget','camera-connection','diary','feeding','household','meal-clock','monitoring','notifications',
    'recording','ring','ring-coverage','ring-download','ring-staging','sample','server','time','warnings','watchers','web-push']
    .map(name=>'backend/'+name+'.mjs'),
  ...['index.html','app.js','client.js','theme.js','styles.css','manifest.webmanifest','sw.js','assets/icons.svg','assets/theme.m4a',
    'assets/portrait.webp','assets/wordmark.webp','assets/paper.webp','assets/mealtime.webp','assets/journal.webp',
    'assets/meal-icons.png','assets/icon-180.png','assets/icon-192.png','assets/icon-512.png','assets/ring.jpg','assets/LUCIDE-LICENSE']
    .map(name=>'web/'+name)
];
export function packageStaging() {
  return buildPackage('telltail-staging.zip',webFiles);
}

export function packageAnalysis() {
  return buildPackage('telltail-staging-analysis.zip',['aws/analysis.mjs','aws/identity.mjs','aws/openai-error.mjs','backend/analysis.mjs',
    'backend/auth.mjs','backend/feeding.mjs','backend/ring-download.mjs','backend/ring-clip.mjs','backend/video.mjs']);
}

// Bundle just the pinned Web Push dependency. No install scripts, source
// maps, browser credentials or unrelated build dependencies in the ZIP.
function pushBundle() {
  const require=createRequire(new URL('../infra/package.json',import.meta.url));
  const {outputFiles}=require('esbuild').buildSync({absWorkingDir:root,entryPoints:[require.resolve('web-push')],
    platform:'node',format:'cjs',target:'node24',bundle:true,write:false,minify:true,legalComments:'inline'});
  if(outputFiles.length!==1) throw Error('Invalid Web Push bundle.');
  return outputFiles[0].contents;
}

// Use the same explicit inputs from the standalone build and CDK synthesis.
function buildPackage(name,files) {
  const build=resolve(root,'.build');
  mkdirSync(build,{recursive:true});
  const work=mkdtempSync(resolve(build,'staging-'));
  const archive=resolve(work,'code.zip');
  const target=resolve(build,name);
  try {
    for(const file of files) {
      const source=resolve(root,file);
      const copy=resolve(work,file);
      mkdirSync(dirname(copy),{recursive:true});
      if(file==='aws/push-vendor.cjs') writeFileSync(copy,pushBundle());
      else {
        if(!lstatSync(source).isFile() || realpathSync(source)!==source) throw Error('Invalid package input.');
        copyFileSync(source,copy);
      }
      const sha=process.env.TELLTAIL_REVISION;
      if(sha && ['web/app.js','web/sw.js','aws/staging.mjs'].includes(file)) {
        if(!/^[0-9a-f]{40}$/.test(sha)) throw Error('Invalid revision.');
        const text=readFileSync(copy,'utf8');
        if(!text.includes('__TELLTAIL_BUILD__')) throw Error('Missing release marker.');
        writeFileSync(copy,text.replaceAll('__TELLTAIL_BUILD__',sha.slice(0,12)));
      }
      // Keep the asset hash stable across checkouts and time zones.
      chmodSync(copy,0o644);
      utimesSync(copy,946684800,946684800);
    }
    const options={cwd:work,env:{PATH:'/usr/bin:/bin',TZ:'UTC'},encoding:'utf8'};
    execFileSync('/usr/bin/zip',['-q','-X',archive,...files],options);
    const entries=execFileSync('/usr/bin/unzip',['-Z1',archive],options).trim().split('\n');
    if(entries.length!==files.length || entries.some((file,i)=>file!==files[i])) throw Error('Unexpected archive entries.');
    chmodSync(archive,0o600);
    renameSync(archive,target);
    return target;
  } finally {
    rmSync(work,{recursive:true,force:true});
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  console.log('Built '+packageStaging()+' and '+packageAnalysis()+' from separate allowlists. No deployment.');
}
