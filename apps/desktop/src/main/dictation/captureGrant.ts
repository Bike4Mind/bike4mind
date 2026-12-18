import type { Session } from 'electron';

type GrantSession = Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>;

/**
 * The default session had no permission handler, so Electron granted every request. This keeps that
 * for everything except capture, which narrows to what dictation needs: the microphone, with no
 * camera, asked for by the top frame of one of this app's own windows. Anything else that asks for
 * `media` - a frame inside the page, the developer log or the floating windows - is refused.
 */
export function installCaptureGrant(session: GrantSession, isAppRenderer: (webContentsId: number) => boolean): void {
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (permission !== 'media') return callback(true);
    const types = 'mediaTypes' in details ? details.mediaTypes : undefined;
    const audioOnly = !!types && types.length === 1 && types[0] === 'audio';
    callback(audioOnly && details.isMainFrame && isAppRenderer(contents.id));
  });
  session.setPermissionCheckHandler((contents, permission, _origin, details) => {
    if (permission !== 'media') return true;
    const audioOnly = 'mediaType' in details && details.mediaType === 'audio';
    return audioOnly && details.isMainFrame && !!contents && isAppRenderer(contents.id);
  });
}
