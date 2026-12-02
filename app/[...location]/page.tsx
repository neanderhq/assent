import { notFound } from "next/navigation";
import { Assent } from "../assent/assent";

const id = /^[0-9a-f-]{36}$/i;
function validPath(path:string[]) {
  const [section, key, page, item, action] = path;
  if (section==="auth") return key==="action" && path.length===2;
  if (section==="invite") return /^[a-zA-Z0-9_-]{43}$/.test(key ?? "") && path.length===2;
  if (section!=="workspaces" || !id.test(key ?? "")) return false;
  if (!page) return path.length===2;
  if (page==="new" || page==="settings") return path.length===3;
  return page==="requests" && id.test(item ?? "") && (path.length===4 || (path.length===5 && action==="edit"));
}

export default async function Page({params,searchParams}:{
  params:Promise<{location:string[]}>;
  searchParams:Promise<Record<string,string|string[]|undefined>>;
}) {
  const [{location},search] = await Promise.all([params,searchParams]);
  if (!validPath(location)) notFound();
  const query = Object.fromEntries(Object.entries(search).filter((entry):entry is [string,string]=>typeof entry[1]==="string"));
  return <Assent location={location} query={query}/>;
}
