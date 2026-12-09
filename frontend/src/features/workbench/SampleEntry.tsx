import React, { useEffect, useState } from 'react';
import SetupGuide from './SetupGuide';
import { sampleRequest } from '../../api/feedback';
export default function SampleEntry() {
  const [setupOpen, setSetupOpen] = useState(false);
  useEffect(() => {
    let active = true;
    void sampleRequest<{ next_step: string | null }>('/system/setup').then(data => {
      if (active && data.next_step === 'orientation') setSetupOpen(true);
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  return <>
    {setupOpen && <div className="sample-backdrop"><SetupGuide onClose={() => setSetupOpen(false)} /></div>}
  </>;
}
