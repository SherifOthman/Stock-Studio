import { FolderOpen } from 'lucide-react';
import { useState } from 'react';
import { openUnifiedReviewFolder } from '../../utils/unifiedBackup';

export function ShotsFolder() {
  const [failed,setFailed] = useState(false);
  return <button className="vm-control" type="button" title="Open the last 10 screenshots across all studios"
    onClick={async () => {
      try { await openUnifiedReviewFolder(); setFailed(false); }
      catch { setFailed(true); }
    }}>
    <FolderOpen size={15}/>{failed ? 'Retry folder' : 'Shots'}
  </button>;
}
