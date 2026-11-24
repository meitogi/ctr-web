// Player suite : boot → main menu, then the cursor driven by the keyboard and
// by a virtual gamepad. Asserts on window.__ctr, not on pixels.
//
// RUN
//   Build : web/build-web.sh debug -DCTR_WEB_PRELOAD_DISC=ON  (debug : __ctr ;
//           preload : no drop zone to get past)
//   Serve : python3 web/test/player/serve.py build-web-debug 25303
//           (no-store : the agent browser caches across runs ; port forwarded)
//   Play  : bash plans/ctr-native-web/tools/play.sh menu <session> 25303
//           (= node <visual-loop>/scripts/e2e.mjs --suite web/test/player/menu.suite.mjs
//              --url http://localhost:25303/index.html --proofs plans/ctr-native-web/proofs/<session>)
//   Browser : the agent browser (`agent-browser up`), else ctr-browser.sh on the Mac.
// Not a node --test file : `node --test web/test/*.test.js` never loads it.

import { MAIN_MENU, PLAYER, bootToMenu, brief, menuTo, open, recordWithSound, startAt, state, vblankAdvances } from './ctr.mjs'

export const meta = {
	url: 'http://localhost:25303/index.html',
	login: false,
	player: PLAYER,
}

export const tags = {
	'BOOT-MENU': ['boot', 'menu'],
	'MENU-KEYBOARD': ['menu', 'input'],
	'MENU-PAD': ['menu', 'input'],
}

export default async ctx => {
	// BOOT-MENU boots for real ; the others start from the main menu's snapshot (ctr.mjs startAt)
	await ctx.scenario('BOOT-MENU', async () => {
		await open(ctx)
		const s = await bootToMenu(ctx)
		await ctx.shot('main-menu')
		const vblanks = await vblankAdvances(ctx)
		const n = await state(ctx)
		if (!(n.fps >= 20)) throw new Error(`fps ${n.fps} on the main menu`)
		return `${brief(s)} · +${vblanks} VBlanks in 2 s · ${n.fps} fps`
	})

	await ctx.scenario('MENU-KEYBOARD', async () => {
		await startAt(ctx, 'menu')
		let path = []
		await recordWithSound(ctx, 'keyboard', async () => {
			path = path.concat(await menuTo(ctx, 'TIME TRIAL', dir => ctx.press(dir === 'down' ? 'ArrowDown' : 'ArrowUp')))
			await ctx.shot('keyboard-time-trial')
			path = path.concat(await menuTo(ctx, 'ADVENTURE', dir => ctx.press(dir === 'down' ? 'ArrowDown' : 'ArrowUp')))
		})
		const s = await state(ctx)
		if (s.menu.id !== MAIN_MENU.ADVENTURE) throw new Error(`cursor on ${s.menu.label}`)
		return path.join(' → ')
	})

	await ctx.scenario('MENU-PAD', async () => {
		await startAt(ctx, 'menu')
		await ctx.pad(0).connect()
		let path = []
		await recordWithSound(ctx, 'pad', async () => {
			path = path.concat(await menuTo(ctx, 'ARCADE', dir => ctx.pad(0).press(dir)))
			await ctx.shot('pad-arcade')
			path = path.concat(await menuTo(ctx, 'ADVENTURE', dir => ctx.pad(0).press(dir)))
		})
		await ctx.pad(0).disconnect()
		return path.join(' → ')
	})
}
