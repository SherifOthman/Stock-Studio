import { useEffect, useState } from 'react';
import { Expand, Minimize } from 'lucide-react';

export function FocusButton() {
  const [focus,setFocus] = useState(false);
  useEffect(() => {
    if (!focus) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('[role="dialog"]')) setFocus(false);
    };
    document.body.classList.add('vm-focus');
    document.addEventListener('keydown', escape);
    return () => {
      document.body.classList.remove('vm-focus');
      document.removeEventListener('keydown', escape);
    };
  }, [focus]);
  return <button className="vm-control vm-focus-btn" type="button" aria-pressed={focus} aria-label={focus?'Exit focus':'Focus canvas'} title={focus?'Exit focus (Esc)':'Focus canvas'} onClick={()=>setFocus(!focus)}>{focus?<Minimize size={16}/>:<Expand size={16}/>}</button>;
}
