import { useFocusEffect,useRouter } from "expo-router";
import { useCallback,useState } from "react";
import { View } from "react-native";
import { Alert,Button } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";
import { loadHomesMoverOffer } from "./client";

export function HomesMoverThankYouEntry({matchId}:{matchId:string}) {
  const {session}=useLocalAuth();
  return <HomesMoverThankYouEntryContent key={`${session?.sessionId ?? "guest"}:${matchId}`} matchId={matchId}/>;
}
function HomesMoverThankYouEntryContent({matchId}:{matchId:string}) {
  const router=useRouter();
  const [available,setAvailable]=useState(false);
  const [error,setError]=useState<string|null>(null);
  const [attempt,setAttempt]=useState(0);
  useFocusEffect(useCallback(()=>{
    let active=true;
    if(attempt>0)setError(null);
    void loadHomesMoverOffer(matchId).then(result=>{if(active){setAvailable(result.available);setError(null);}}).catch((failure:Error)=>{if(active)setError(failure.message);});
    return ()=>{active=false;};
  },[matchId,attempt]));
  if(error)return <View className="gap-2"><Alert message={error} tone="danger"/><Button title="Retry thank-you details" variant="secondary" onPress={()=>setAttempt(value=>value+1)}/></View>;
  return available ? <Button title="Review separate mover thank-you" variant="secondary" onPress={()=>router.push(`/homes/mover-thank-you?matchId=${encodeURIComponent(matchId)}` as never)}/> : null;
}
