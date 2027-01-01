import { useLingui } from "@lingui/react/macro"
import { memo, useEffect, useMemo } from "react"
import ContainersTable from "@/components/containers-table/containers-table"
import { FooterRepoLink } from "@/components/footer-repo-link"
import { M3ePageHero } from "@/components/m3e-page-hero"

export default memo(() => {
	const { t } = useLingui()

	useEffect(() => {
		document.title = `${t`All Containers`} / CF Monitor`
	}, [t])

	return useMemo(
		() => (
			<>
				<M3ePageHero title={t`All Containers`} subtitle={t`Live Docker containers across your systems`} />
				<ContainersTable />
				<FooterRepoLink />
			</>
		),
		[]
	)
})
