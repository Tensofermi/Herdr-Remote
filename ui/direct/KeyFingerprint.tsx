import { useEffect, useState } from 'react';

// Only public OpenSSH wire bytes are fingerprinted here.
export function KeyFingerprint({value}:{value:string}){
  const [pin,setPin]=useState('');
  useEffect(()=>{
    let current=true;
    setPin('');
    try {
      const raw=Uint8Array.from(atob(value.trim().split(/\s+/)[1]),c=>c.charCodeAt(0));
      void crypto.subtle.digest('SHA-256',raw).then(hash=>{
        if(current)setPin('SHA256:'+btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/=+$/,''));
      }).catch(()=>{});
    }catch{ /* No valid public key selected. */ }
    return ()=>{current=false};
  },[value]);
  return pin?<small style={{display:'block',overflowWrap:'anywhere',userSelect:'text'}}>设备公钥指纹 {pin}</small>:null;
}
