export function Logo({ className }: { className?: string }) {
	return (
		<span className={`m3e-wordmark ${className ?? ""}`} role="img" aria-label="CF Monitor">
			<span className="m3e-wordmark-icon" aria-hidden="true">
				<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
					<path d="M2 12h4l2.5-6 4 12 2.5-6H22" />
				</svg>
			</span>
			<span className="m3e-wordmark-text">
				CF&nbsp;<em>Monitor</em>
			</span>
		</span>
	)
}
