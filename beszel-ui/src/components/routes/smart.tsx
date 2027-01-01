import { useEffect } from "react"
import SmartTable from "@/components/routes/system/smart-table"
import { FooterRepoLink } from "@/components/footer-repo-link"
import { M3ePageHero } from "@/components/m3e-page-hero"

export default function Smart() {
	useEffect(() => {
		document.title = `S.M.A.R.T. / CF Monitor`
	}, [])

	return (
		<>
			<M3ePageHero title="S.M.A.R.T." subtitle="Disk health, wear and lifetime writes" />
			<SmartTable />
			<FooterRepoLink />
		</>
	)
}
