import { useMemo } from "react"

function greetingByHour(hour: number): { title: string } {
  if (hour >= 5 && hour < 11) {
    return { title: "早上好，今天从哪件事开始？" }
  }
  if (hour >= 11 && hour < 13) {
    return { title: "中午好，午休前要安排点什么？" }
  }
  if (hour >= 13 && hour < 18) {
    return { title: "下午好，交给我吧" }
  }
  if (hour >= 18 && hour < 23) {
    return { title: "晚上好，今晚想做点什么？" }
  }
  return { title: "夜深了，注意休息" }
}

export function Greeting() {
  const greeting = useMemo(() => greetingByHour(new Date().getHours()), [])

  return (
    <header className="page-in flex flex-col items-center gap-2 text-center">
      <h1 className="font-heading text-display leading-tight font-semibold tracking-[0.01em] text-foreground">
        {greeting.title}
      </h1>
      <p className="text-label tracking-[0.08em] text-subtle-foreground">
        方寸之间 · 掌控一切
      </p>
    </header>
  )
}
