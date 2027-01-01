import type { ReactNode } from "react"

export function M3ePageHero({ title, subtitle, children }: { title: ReactNode; subtitle?: ReactNode; children?: ReactNode }) {
	return (
		<section className="m3e-hero m3e-page-hero">
			<div className="min-w-0">
				<h1 className="m3e-display">{title}</h1>
				{subtitle ? <p className="m3e-hero-sub">{subtitle}</p> : null}
			</div>
			{children ? <div className="m3e-hero-actions">{children}</div> : null}
		</section>
	)
}
