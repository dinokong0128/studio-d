import type { ReactNode } from "react";
export const metadata = { title: "Studio-D · Story Planner" };
export default function Layout({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<body
				style={{
					margin: "3vh auto",
					maxWidth: 1240,
					padding: 24,
					fontFamily: "system-ui",
					color: "#163439",
					background: "#f4f6f1",
				}}
			>
				{children}
			</body>
		</html>
	);
}
