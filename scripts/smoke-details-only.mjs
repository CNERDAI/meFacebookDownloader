import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
const base=process.argv[2] || 'http://127.0.0.1:3010';
const url=process.env.SMOKE_VIDEO_URL || 'https://www.facebook.com/gov.sg/videos/10154383743583686/';
const started=Date.now();
const request=async(path,options)=>{const response=await fetch(base+path,{...options,signal:AbortSignal.timeout(100000)});assert.ok(response.ok,`${path}: HTTP ${response.status} ${await response.clone().text()}`);return response.json();};
const {jobId}=await request('/api/facebook/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url,format:'details'})});
let details,seenMetadata=false;
while(Date.now()-started<240000){
 details=await request(`/api/facebook/jobs/${jobId}/details`);
 if(details.metadata)seenMetadata=true;
 if(details.stage==='error')throw new Error(details.error);
 const status=await request(`/api/facebook/jobs/${jobId}/status`);
 if(status.status==='ready'){
  assert.equal(details.stage,'complete');assert.ok(details.transcript?.text);assert.ok(seenMetadata);assert.equal(status.fileSize,0);assert.equal(status.filename,null);
  const file=await fetch(`${base}/api/facebook/jobs/${jobId}/file`);assert.equal(file.status,404);
  const files=await readdir(tmpdir());assert.ok(!files.some(f=>f.startsWith(`mefbdl-${jobId}.`)||f.startsWith(`mefbdl-${jobId}-`)),'Details-only temporary files must be cleaned');
  console.log(JSON.stringify({test:'details-only',source:details.transcript.source,characters:details.transcript.text.length,elapsedMs:Date.now()-started,mediaEndpoint:404,temporaryFiles:0}));
  await fetch(`${base}/api/facebook/jobs/${jobId}/complete`,{method:'POST'});process.exit(0);
 }
 await new Promise(r=>setTimeout(r,1000));
}
throw new Error('Details-only smoke timed out');
