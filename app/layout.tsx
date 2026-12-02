import "./style.css";
import type { ReactNode } from "react";
import project from '../project.json';
export const metadata = { title: project.name };
export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
