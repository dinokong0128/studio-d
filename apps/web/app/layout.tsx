import type { ReactNode } from "react";
export const metadata = { title: "Studio-D · Local status" };
export default function Layout({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<body
				style={{
					margin: "12vh auto",
					maxWidth: 640,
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
