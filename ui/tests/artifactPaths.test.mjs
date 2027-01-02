import test from 'node:test';
import assert from 'node:assert/strict';
import { outputs, resolveOutput } from '../direct/artifactPaths.ts';

const cwd = '/srv/demo/My Project';
test('local Markdown, absolute and relative paths preserve filenames and deduplicate', () => {
  const text = '![test](./figures/a.png) [图](file:///srv/demo/My%20Project/figures/a.png)\n' +
    '网页 `报告 1.html`，打开 ~/demo/c.webp 或 /srv/demo/plot.gif。';
  assert.deepEqual(outputs(text, cwd).map(f => f.path), [
    cwd + '/figures/a.png', cwd + '/报告 1.html', '~/demo/c.webp', '/srv/demo/plot.gif',
  ]);
  assert.equal(outputs(Array(12).fill('').map((_,i) => 'f'+i+'.jpg').join(' '), cwd).length,8);
});

test('no network, hidden file, traversal or ambiguous path becomes a local preview', () => {
  for(const raw of ['https://example.org/a.jpg','//host/a.png','../secret.html','%2e%2e/a.jpg',
    '~/.ssh/foo.png','/a/./b.png','file://host/a.png','bad.jpg?q','x.svg','x.js','a%00.png']){
    assert.equal(resolveOutput(raw, cwd), undefined,raw);
    assert.deepEqual(outputs('![a]('+raw+')', cwd),[]);
  }
  assert.deepEqual(outputs('https://example.org/chart.png [report](https://example.org/a.htm)', cwd),[]);
  assert.deepEqual(outputs('relative.jpg'),[]);
});

test('inline content needs a closed HTML block, complete page or raster Markdown image', () => {
  const html = '<details>report.png</details>';
  assert.deepEqual(outputs('~~~html\n'+html+'\n~~~',cwd),[{name:'片段 1.html',html}]);
  assert.deepEqual(outputs('~~~html\n'+html,cwd),[]);
  assert.deepEqual(outputs('~~~js\nreport.png\n~~~',cwd),[]);
  assert.equal(outputs('<html>report.png</html>',cwd)[0].html,'<html>report.png</html>');
  assert.equal(outputs('![img](data:image/png;base64,AAAA)',cwd)[0].image,'data:image/png;base64,AAAA');
  assert.deepEqual(outputs('![img](data:text/html;base64,AAAA)',cwd),[]);
  assert.deepEqual(outputs('![img](data:image/png;base64,AAA===)',cwd),[]);
  const image=bytes=>'![img](data:image/png;base64,'+Buffer.alloc(bytes).toString('base64')+')';
  assert.equal(outputs(image(8*1024*1024),cwd).length,1);
  assert.deepEqual(outputs(image(8*1024*1024+1),cwd),[]);
});

test('server document links, including scoped Gemini and upload paths',()=>{
  const scratch='/srv/demo/.gemini/antigravity-cli/brain/12345678-1234-4321-8abc-000000000002/scratch/guide.pdf';
  const upload='/srv/demo/.herdr-uploads/ABCabc123456-proof.md';
  const links='[PDF](file://'+scratch+') [Notes](file://'+upload+') ./check.txt';
  assert.deepEqual(outputs(links,cwd).map(f=>f.path),[scratch,upload,cwd+'/check.txt']);
  for(const bad of [scratch.replace('scratch','logs'),scratch.replace('scratch/','scratch/../'),
      '/home/demo/.ssh/private.txt','https://example.org/test.pdf','file://host/test.pdf']){
    assert.equal(resolveOutput(bad,cwd),undefined);
  }
});
