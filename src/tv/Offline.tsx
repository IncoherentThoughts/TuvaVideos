// The screen for a Library Server that answered but cannot serve the library: its drive is not connected, or the
// library failed to load. Never a dead end: Try again, Another connection (the shell's connection chooser, or on an
// older shell the other servers it finds) and Exit; Back goes to another connection.
import type { ComponentChildren } from "preact"
import { useLayoutEffect, useRef, useState } from "preact/hooks"
import { exitApp, shell, type ShellServer } from "./data"
import { findByKey, focusEl, itemsIn, moveFocus } from "./focus"
import { useKeyHandler } from "./input"
import { Btn } from "./ui"

type Others = null | "looking" | (ShellServer & { current: boolean })[]

export function Offline({ title, detail, retry }: { title: string; detail: ComponentChildren; retry: () => void }) {
  const root = useRef<HTMLDivElement>(null)
  const sh = shell()
  const chooser = typeof sh?.connections === "function" ? sh.connections : null
  const canList = !chooser && typeof sh?.servers === "function" && typeof sh?.switchTo === "function"
  const [others, setOthers] = useState<Others>(null)
  const asked = useRef(0)

  const another = () => {
    if (chooser) return chooser()
    if (!canList) return
    const n = ++asked.current
    setOthers("looking")
    sh!.servers!().then(
      (l) => n === asked.current && setOthers(l),
      () => n === asked.current && setOthers([]),
    )
  }

  useLayoutEffect(() => {
    const r = root.current
    if (r) focusEl(itemsIn(r)[0] ?? null, 0)
  }, [])
  useLayoutEffect(() => {
    const r = root.current
    if (!r || !Array.isArray(others)) return
    const other = others.find((v) => !v.current)
    focusEl((other && findByKey(r, `o-srv-${other.address}`)) ?? findByKey(r, "o-another"), 0)
  }, [others])

  useKeyHandler(true, (k) => {
    const r = root.current
    if (!r) return false
    switch (k.action) {
      case "up":
      case "down":
      case "left":
      case "right":
        moveFocus(r, k.action, 0)
        return true
      case "enter":
        ;(document.activeElement as HTMLElement | null)?.click()
        return true
      case "back":
        if (others) {
          asked.current++
          setOthers(null)
          focusEl(findByKey(r, "o-another"), 0)
        } else if (chooser || canList) another()
        else exitApp()
        return true
    }
    return false
  })

  return (
    <div class="offline" ref={root} data-zone="offline">
      <h1>{title}</h1>
      <div class="detail">{detail}</div>
      <div class="obtns">
        <Btn itemKey="o-retry" zone="offline" onPress={retry}>
          Try again
        </Btn>
        {(chooser || canList) && (
          <Btn itemKey="o-another" zone="offline" onPress={another}>
            Another connection
          </Btn>
        )}
        {sh && (
          <Btn itemKey="o-exit" zone="offline" onPress={() => exitApp()}>
            Exit
          </Btn>
        )}
      </div>
      {others && (
        <div class="osrv">
          {others === "looking" ? (
            <div class="onote">Looking for Library Servers…</div>
          ) : (
            <>
              {others.map((v) => (
                <Btn
                  key={v.address}
                  itemKey={`o-srv-${v.address}`}
                  zone="offline"
                  class={v.current ? "on" : undefined}
                  onPress={() => (v.current ? retry() : sh!.switchTo!(v.address))}
                >
                  {v.name}
                  {v.home && <small> Home</small>}
                  {v.current && <small> (this one)</small>}
                </Btn>
              ))}
              {!others.some((v) => !v.current) && <div class="onote">No other Library Server answered</div>}
            </>
          )}
        </div>
      )}
      <div class="ohint">{chooser || canList ? "◀▶▲▼ move · Enter press · Back: another connection" : "◀▶▲▼ move · Enter press"}</div>
    </div>
  )
}
