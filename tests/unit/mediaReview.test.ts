import test from 'node:test';
import assert from 'node:assert/strict';
import { ImageSessionStore } from '../../image-mcp-server/src/sessionState';
import { VideoSessionStore } from '../../video-mcp-server/src/sessionState';
import { eligibleForBatch, invalidateReview } from '../../src/utils/mediaReview';

test('settings invalidate a passed review, but resyncing identical values preserves it', () => {
  const video = new VideoSessionStore({persist:false});
  const image = new ImageSessionStore({persist:false});
  video.setAudit({...video.getTabState().audit,status:'pass'});
  image.setAudit({...image.getTab().audit,status:'pass'});
  for (const store of [video,image]) {
    store.setTabStatus('ready');
    store.updateSettings({});
    assert.equal(store.listTabs()[0].status,'ready');
    assert.equal(store.listTabs()[0].auditStatus,'pass');
  }
  video.updateSettings({fps:video.getTabState().settings.fps===30?60:30});
  image.updateSettings({backgroundMode:'black'});
  for (const store of [video,image]) {
    const tab=store.listTabs()[0];
    assert.equal(tab.auditStatus,'unrun');
    assert.equal(tab.status,'in_progress');
    assert.equal(eligibleForBatch({...tab,hasScene:true,status:'ready'}),false);
    const ready={...tab,hasScene:true,status:'ready' as const,auditStatus:'pass' as const};
    assert.equal(eligibleForBatch(ready),true);
    assert.equal(eligibleForBatch(invalidateReview(ready)),false);
    assert.equal(invalidateReview({...ready,status:'rendering'}).status,'rendering');
  }
});
