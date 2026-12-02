"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { PanelLeftClose } from "lucide-react";
import { Button } from "@/components/ui/button";

const controlSelector = "button, a[href], input, select, textarea, [tabindex]";
const activeElement = () => document.activeElement instanceof HTMLElement ? document.activeElement : null;

function usable(element: HTMLElement) {
  return element.tabIndex >= 0 && !element.matches(":disabled") && !element.closest("[inert]")
    && element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
}

export function WorkspaceFocus({children}:{children:ReactNode}) {
  const container = useRef<HTMLDivElement>(null);
  const [showClose,setShowClose] = useState(false);
  const closeNav = () => container.current?.querySelector<HTMLButtonElement>(".at-workspace__scrim")?.click();

  useEffect(() => {
    const root = container.current;
    if (!root) return;
    // The pinned pack owns both overlays and their close actions. This boundary
    // supplies focus containment for the collection and its responsive navigation.
    const mobile = window.matchMedia("(max-width: 720px)");
    let current: {kind:"nav"|"record";panel:HTMLElement;opener:HTMLElement|null;blocked:HTMLElement[]} | null = null;
    let pointerOpener: HTMLElement | null = null;
    let pendingFocus: number | undefined;
    const isNested = () => !!activeElement()?.closest('[role="dialog"], [role="menu"], [role="listbox"]');
    const select = (selector:string) => root.querySelector<HTMLElement>(selector);
    const controls = (panel:HTMLElement) => [...panel.querySelectorAll<HTMLElement>(controlSelector)].filter(usable);
    const restore = () => {
      if (!current) return;
      if (pendingFocus !== undefined) cancelAnimationFrame(pendingFocus);
      const {opener,blocked} = current;
      current = null;
      for (const element of blocked) element.inert = false;
      if (opener?.isConnected && usable(opener)) opener.focus({preventScroll:true});
    };
    const sync = () => {
      const nav = select(".at-workspace__navigation");
      if (nav && !nav.hasAttribute("role")) nav.setAttribute("role","region");
      const menu = select(".at-workspace__menu-button");
      const record = select(".at-framework__record-drawer.is-open");
      const navOpen = mobile.matches && !!nav?.classList.contains("is-open");
      const panel = navOpen ? nav : record;
      const kind = navOpen ? "nav" : "record";
      if (current?.panel === panel) return;
      const opener = navOpen ? menu : activeElement() ?? pointerOpener;
      restore();
      setShowClose(navOpen);
      if (!panel) return;
      const blocked = (navOpen ? [select(".at-workspace__main")] : [
        select(".at-framework__object-collection"), nav, menu, select(".at-framework__header-actions"),
      ]).filter((element):element is HTMLElement=>!!element);
      for (const element of blocked) element.inert = true;
      current = {kind,panel,opener:opener===document.body ? pointerOpener : opener,blocked};
      pointerOpener = null;
      let frames = 0;
      const focusPanel = () => {
        if (current?.panel !== panel) return;
        const initial = navOpen ? controls(panel)[0] : panel.querySelector<HTMLElement>(".at-record-page__actions button") ?? controls(panel)[0];
        if (initial && usable(initial)) initial.focus({preventScroll:true});
        if (activeElement() !== initial && ++frames < 12) pendingFocus = requestAnimationFrame(focusPanel);
      };
      pendingFocus = requestAnimationFrame(focusPanel);
    };
    const rememberPointer = (event:PointerEvent) => {
      if (!current && event.target instanceof Element) pointerOpener = event.target.closest<HTMLElement>(controlSelector);
    };
    const handleKey = (event:KeyboardEvent) => {
      if (!current || isNested()) return;
      const close = current.kind === "nav"
        ? select(".assent-close-navigation") : select('[aria-label="Close record"]');
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (current.kind === "nav") select(".at-workspace__scrim")?.click();
        else close?.click();
      } else if (event.key === "Tab") {
        const recordNavigation = select(".at-framework__record-navigation");
        const headerControls = current.kind === "record" && recordNavigation
          ? controls(recordNavigation) : close && usable(close) ? [close] : [];
        const nextControls = [...headerControls,...controls(current.panel)];
        if (!nextControls.length) return;
        const index = nextControls.findIndex((element)=>element === activeElement());
        const offset = event.shiftKey ? -1 : 1;
        const next = index < 0 ? (event.shiftKey ? nextControls.length-1 : 0) :
          (index+offset+nextControls.length)%nextControls.length;
        event.preventDefault();
        nextControls[next].focus();
      }
    };
    const changes = new MutationObserver(sync);
    changes.observe(root,{subtree:true,childList:true,attributes:true,attributeFilter:["class"]});
    root.addEventListener("pointerdown",rememberPointer,true);
    document.addEventListener("keydown",handleKey,true);
    mobile.addEventListener("change",sync);
    sync();
    return () => {
      changes.disconnect();
      root.removeEventListener("pointerdown",rememberPointer,true);
      document.removeEventListener("keydown",handleKey,true);
      mobile.removeEventListener("change",sync);
      restore();
    };
  },[]);
  return <div ref={container}>
    {children}
    {showClose && <Button type="button" className="assent-close-navigation" variant="outline"
      aria-label="Close workspace navigation" title="Close workspace navigation" onClick={closeNav}>
      <PanelLeftClose aria-hidden="true"/>
    </Button>}
  </div>;
}
