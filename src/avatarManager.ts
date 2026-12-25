import * as crypto from 'crypto';
import * as dns from 'dns';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as path from 'path';
import { URL } from 'url';
import { getConfig } from './config';
import { DataSource } from './dataSource';
import { ExtensionState } from './extensionState';
import { Logger } from './logger';
import { Disposable, toDisposable } from './utils/disposable';
import { EventEmitter } from './utils/event';

const hasOwn = Object.prototype.hasOwnProperty;
const AVATAR_CACHE_MAX_ENTRIES = 500;
const AVATAR_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
const AVATAR_MAX_REDIRECTS = 3;

/**
 * How long after its last refresh an avatar is expired at startup. An avatar's timestamp is
 * refreshed whenever its email appears in a loaded view, so an expired avatar belongs to a
 * contributor no open repository has shown for that long (it is re-fetched if it appears again).
 */
const AVATAR_EXPIRY_MS = 15552000000; // 180 days x 24 hours x 60 minutes x 60 seconds x 1000 milliseconds

/**
 * Manages fetching and caching Avatars.
 */
export class AvatarManager extends Disposable {
	private readonly dataSource: DataSource;
	private readonly extensionState: ExtensionState;
	private readonly logger: Logger;
	private readonly avatarStorageFolder: string;
	private readonly avatarEventEmitter: EventEmitter<AvatarEvent>;

	private avatars: AvatarCache;
	private queue: AvatarRequestQueue;
	private remoteSourceCache: { [repo: string]: RemoteSource } = Object.create(null);
	private interval: NodeJS.Timeout | null = null;
	private inFlightDownloads = 0;

	private githubTimeout: number = 0;
	private gitLabTimeout: number = 0;

	/**
	 * Creates the Git Graph Avatar Manager.
	 * @param dataSource The Git Graph DataSource instance.
	 * @param extensionState The Git Graph ExtensionState instance.
	 * @param logger The Git Graph Logger instance.
	 */
	constructor(dataSource: DataSource, extensionState: ExtensionState, logger: Logger) {
		super();
		this.dataSource = dataSource;
		this.extensionState = extensionState;
		this.logger = logger;
		this.avatarStorageFolder = this.extensionState.getAvatarStoragePath();
		this.avatarEventEmitter = new EventEmitter<AvatarEvent>();
		this.avatars = Object.assign(Object.create(null), this.extensionState.getAvatarCache());
		this.queue = new AvatarRequestQueue(() => {
			if (this.interval !== null) return;
			this.interval = setInterval(() => {
				// Fetch avatars every 10 seconds
				this.fetchAvatarsInterval();
			}, 10000);
			this.fetchAvatarsInterval();
		});

		this.registerDisposables(
			// Stop fetching avatars when disposed
			toDisposable(() => {
				this.stopInterval();
			}),

			// Dispose the avatar event emitter
			this.avatarEventEmitter
		);
	}

	/**
	 * Stops the interval used to fetch avatars.
	 */
	private stopInterval() {
		if (this.interval !== null) {
			clearInterval(this.interval);
			this.interval = null;
			this.remoteSourceCache = Object.create(null);
		}
	}

	/**
	 * Fetch an avatar, either from the cache if it already exists, or queue it to be fetched.
	 * @param email The email address identifying the avatar.
	 * @param repo The repository that the avatar is used in.
	 * @param remote The remote that the avatar can be fetched from.
	 * @param commits The commits that reference the avatar.
	 */
	public fetchAvatarImage(email: string, repo: string, remote: string | null, commits: string[]) {
		if (hasOwn.call(this.avatars, email)) {
			// Avatar exists in the cache
			let t = (new Date()).getTime();
			if (this.avatars[email].timestamp < t - 1209600000 || (this.avatars[email].identicon && this.avatars[email].timestamp < t - 345600000)) {
				// Refresh avatar after 14 days, or if an avatar couldn't previously be found after 4 days
				this.queue.add(email, repo, remote, commits, false);
			}

			this.emitAvatar(email).catch(() => {
				// Avatar couldn't be found, request it again
				this.removeAvatarFromCache(email);
				this.queue.add(email, repo, remote, commits, true);
			});
		} else {
			// Avatar not in the cache, request it
			this.queue.add(email, repo, remote, commits, true);
		}
	}

	/**
	 * Get the image data of an avatar.
	 * @param email The email address identifying the avatar.
	 * @returns A base64 encoded data URI if the avatar exists, otherwise NULL.
	 */
	public getAvatarImage(email: string) {
		return new Promise<string | null>((resolve) => {
			if (hasOwn.call(this.avatars, email) && typeof this.avatars[email].image === 'string' && path.basename(this.avatars[email].image) === this.avatars[email].image) {
				// The image path is captured before the callback: expireOldAvatars or a failed
				// re-fetch can replace the cache entry while the read is in flight, and reading
				// the (then-different) extension back would mislabel the data URI's mime type.
				const image = this.avatars[email].image;
				fs.readFile(this.avatarStorageFolder + '/' + image, (err, data) => {
					if (err || !data) {
						resolve(null);
						return;
					}
					const dot = image.lastIndexOf('.');
					const ext = dot >= 0 ? image.substring(dot + 1).toLowerCase() : '';
					// An .svg file is image/svg+xml — the bare "image/svg" the extension split
					// produced is not a valid mime type and the webview would refuse to render it.
					const mime = ext === 'svg' ? 'svg+xml' : ext;
					resolve(mime === '' ? null : 'data:image/' + mime + ';base64,' + data.toString('base64'));
				});
			} else {
				resolve(null);
			}
		});
	}

	/**
	 * Get the Event that can be used to subscribe to receive requested avatars.
	 * @returns The Event.
	 */
	get onAvatar() {
		return this.avatarEventEmitter.subscribe;
	}

	/**
	 * Remove an avatar from the cache.
	 * @param email The email address identifying the avatar.
	 */
	private removeAvatarFromCache(email: string) {
		const avatar = this.avatars[email];
		if (avatar !== undefined) this.deleteAvatarImage(avatar);
		delete this.avatars[email];
		this.extensionState.removeAvatarFromCache(email);
	}

	/**
	 * Remove avatars that have not been used for 180 days, and delete any avatar image file that no
	 * remaining cache entry references — the folder would otherwise only ever grow (a re-fetch of
	 * the same email overwrites its file, but a removed or failed fetch leaves the file behind).
	 */
	public expireOldAvatars() {
		const expireBefore = (new Date()).getTime() - AVATAR_EXPIRY_MS;
		const expired: string[] = [];
		for (const email of Object.keys(this.avatars)) {
			if (this.avatars[email].timestamp < expireBefore) expired.push(email);
		}
		if (expired.length > 0) {
			for (const email of expired) {
				this.deleteAvatarImage(this.avatars[email]);
				delete this.avatars[email];
			}
			this.extensionState.removeAvatarsFromCache(expired);
			this.logger.log('Expired ' + expired.length + ' avatar' + (expired.length === 1 ? '' : 's') + ' that had not been used for 180 days');
		}
		this.deleteOrphanAvatarImages();
	}

	/**
	 * Delete the image file of an avatar from the Avatar Storage Folder. The cache entry is always
	 * removed with the file, so a file that is already gone (or cannot be deleted) is ignored.
	 * @param avatar The avatar whose image file should be deleted.
	 */
	private deleteAvatarImage(avatar: Avatar) {
		if (avatar.image && path.basename(avatar.image) === avatar.image) {
			fs.unlink(this.avatarStorageFolder + '/' + avatar.image, () => { });
		}
	}

	/**
	 * Delete any image file in the Avatar Storage Folder that no avatar in the cache references.
	 * Such files are orphaned by failed downloads and by cache entries removed in earlier sessions.
	 */
	private deleteOrphanAvatarImages() {
		if (this.inFlightDownloads > 0 || this.queue.hasItems()) return;
		fs.readdir(this.avatarStorageFolder, (err, files) => {
			if (err || this.inFlightDownloads > 0) return;
			const referenced = new Set<string>();
			for (const email of Object.keys(this.avatars)) {
				if (this.avatars[email].image) referenced.add(this.avatars[email].image);
			}
			for (let i = 0; i < files.length; i++) {
				if (!referenced.has(files[i])) fs.unlink(this.avatarStorageFolder + '/' + files[i], () => { });
			}
		});
	}

	/**
	 * Remove all avatars from the cache.
	 * @returns A Thenable resolving to the ErrorInfo that resulted from executing this method.
	 */
	public clearCache() {
		this.avatars = Object.create(null);
		return this.extensionState.clearAvatarCache();
	}

	/**
	 * Triggered by an interval to fetch avatars from Github, GitLab and Gravatar.
	 */
	private async fetchAvatarsInterval() {
		if (this.queue.hasItems()) {
			let avatarRequest = this.queue.takeItem();
			if (avatarRequest === null) return; // No avatar can be checked at the current time

			let remoteSource = await this.getRemoteSource(avatarRequest); // Fetch the remote source of the avatar
			switch (remoteSource.type) {
				case 'github':
					this.fetchFromGithub(avatarRequest, remoteSource.owner, remoteSource.repo);
					break;
				case 'gitlab':
					this.fetchFromGitLab(avatarRequest);
					break;
				default:
					this.fetchFromGravatar(avatarRequest);
			}
		} else {
			// Stop the interval if there are no items remaining in the queue
			this.stopInterval();
		}
	}

	/**
	 * Get the remote source of an avatar request.
	 * @param avatarRequest The avatar request.
	 * @returns The remote source.
	 */
	private async getRemoteSource(avatarRequest: AvatarRequestItem) {
		if (hasOwn.call(this.remoteSourceCache, avatarRequest.repo)) {
			// If the repo exists in the cache of remote sources
			return this.remoteSourceCache[avatarRequest.repo];
		} else {
			// Fetch the remote repo source
			let remoteSource: RemoteSource = { type: 'gravatar' };
			if (avatarRequest.remote !== null) {
				let remoteUrl = await this.dataSource.getRemoteUrl(avatarRequest.repo, avatarRequest.remote);
				if (remoteUrl !== null) {
					// Depending on the domain of the remote repo source, determine the type of source it is
					let match;
					// A GitHub remote need not carry the `.git` suffix (forks and some clones omit
					// it), and `.+?` keeps the optional suffix from swallowing the repo name.
					if ((match = remoteUrl.match(/^(https:\/\/github\.com\/|git@github\.com:)([^\/]+)\/(.+?)(?:\.git)?\/?$/)) !== null) {
						remoteSource = { type: 'github', owner: match[2], repo: match[3] };
					} else if (remoteUrl.startsWith('https://gitlab.com/') || remoteUrl.startsWith('git@gitlab.com:')) {
						remoteSource = { type: 'gitlab' };
					}
				}
			}
			this.remoteSourceCache[avatarRequest.repo] = remoteSource; // Add the remote source to the cache for future use
			return remoteSource;
		}
	}

	/**
	 * Fetch an avatar from Github.
	 * @param avatarRequest The avatar request to fetch.
	 * @param owner The owner of the repository.
	 * @param repo The repository that the avatar is used in.
	 */
	private fetchFromGithub(avatarRequest: AvatarRequestItem, owner: string, repo: string) {
		let t = (new Date()).getTime();
		if (t < this.githubTimeout) {
			// Defer request until after timeout
			this.queue.addItem(avatarRequest, this.githubTimeout, false);
			this.fetchAvatarsInterval();
			return;
		}

		this.logger.log('Requesting Avatar for ' + maskEmail(avatarRequest.email) + ' from GitHub');

		if (avatarRequest.commits.length === 0) {
			this.fetchFromGravatar(avatarRequest);
			return;
		}
		const commitIndex = avatarRequest.commits.length < 5
			? Math.max(0, avatarRequest.commits.length - 1 - avatarRequest.attempts)
			: Math.round((4 - Math.min(4, avatarRequest.attempts)) * 0.25 * (avatarRequest.commits.length - 1));

		let triggeredOnError = false;
		const onError = () => {
			if (!triggeredOnError) {
				// If an error occurs, try again after 5 minutes
				triggeredOnError = true;
				this.githubTimeout = t + 300000;
				this.queue.addItem(avatarRequest, this.githubTimeout, false);
			}
		};

		https.get({
			hostname: 'api.github.com',
			path: '/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo) + '/commits/' + encodeURIComponent(avatarRequest.commits[commitIndex]),
			headers: { 'User-Agent': 'git-graph-rs' },
			agent: false, timeout: 15000
		}, (res) => {
			let respBody = '';
			let respBytes = 0;
			res.on('data', (chunk: Buffer) => {
				respBytes += chunk.length;
				if (respBytes > AVATAR_MAX_BYTES) {
					res.destroy(new Error('avatar metadata too large'));
					return;
				}
				respBody += chunk;
			});
			res.on('end', async () => {
				if (res.headers['x-ratelimit-remaining'] === '0') {
					// If the GitHub Api rate limit was reached, store the github timeout to prevent subsequent requests
					if (/^\d+$/.test(<string>res.headers['x-ratelimit-reset'] ?? '')) {
						this.githubTimeout = parseInt(<string>res.headers['x-ratelimit-reset']) * 1000;
					} else {
						this.githubTimeout = Math.max(Number.isFinite(this.githubTimeout) ? this.githubTimeout : 0, t + 600000);
					}
					this.logger.log('GitHub API Rate Limit Reached - Paused fetching from GitHub until the Rate Limit is reset');
				}

				if (res.statusCode === 200) { // Success
					let commit: any;
					try {
						commit = JSON.parse(respBody);
					} catch (error) {
						this.logger.log('GitHub API returned a malformed response for ' + maskEmail(avatarRequest.email));
						commit = null;
					}
					if (commit && commit.author && typeof commit.author.avatar_url === 'string') { // Avatar url found
						let avatarUrlStr = commit.author.avatar_url;
						try {
							const parsedAvatarUrl = new URL(avatarUrlStr);
							parsedAvatarUrl.searchParams.set('size', '162');
							avatarUrlStr = parsedAvatarUrl.toString();
						} catch (_) {
							avatarUrlStr = '';
						}
						if (avatarUrlStr !== '') {
							const img = await this.downloadAvatarImage(avatarRequest.email, avatarUrlStr);
							if (img !== null) {
								this.saveAvatar(avatarRequest.email, img, false);
							} else {
								this.logger.log('Failed to download avatar from GitHub for ' + maskEmail(avatarRequest.email));
							}
							return;
						}
					}
				} else if (res.statusCode === 403 || res.statusCode === 429) {
					// Rate limited (or forbidden): wait for the announced reset, or at least a
					// bounded 10-minute backoff — a 403/429 whose headers carry no reset time
					// would otherwise re-queue on the stale, already-expired timeout and spin.
					this.githubTimeout = Math.max(Number.isFinite(this.githubTimeout) ? this.githubTimeout : 0, t + 600000);
					if (/^\d+$/.test(<string>res.headers['x-ratelimit-reset'] ?? '')) {
						this.githubTimeout = Math.max(this.githubTimeout, parseInt(<string>res.headers['x-ratelimit-reset']) * 1000);
					}
					this.queue.addItem(avatarRequest, this.githubTimeout, false);
					return;
				} else if (res.statusCode === 422 && avatarRequest.commits.length > avatarRequest.attempts + 1 && avatarRequest.attempts < 4) {
					// Commit not found on remote, try again with the next commit if less than 5 attempts have been made
					this.queue.addItem(avatarRequest, 0, true);
					return;
				} else if (res.statusCode! >= 500) {
					// If server error, try again after 10 minutes
					this.githubTimeout = t + 600000;
					this.queue.addItem(avatarRequest, this.githubTimeout, false);
					return;
				}
				this.fetchFromGravatar(avatarRequest); // Fallback to Gravatar
			});
			res.on('error', onError);
		}).on('error', onError)
			// The timeout option only emits an event — without a listener a stalled connection is
			// never torn down (and this avatar's queue slot was already consumed)
			.on('timeout', function (this: http.ClientRequest) {
				this.destroy(new Error('avatar request timed out'));
			});
	}

	/**
	 * Fetch an avatar from GitLab.
	 * @param avatarRequest The avatar request to fetch.
	 */
	private fetchFromGitLab(avatarRequest: AvatarRequestItem) {
		let t = (new Date()).getTime();
		if (t < this.gitLabTimeout) {
			// Defer request until after timeout
			this.queue.addItem(avatarRequest, this.gitLabTimeout, false);
			this.fetchAvatarsInterval();
			return;
		}

		this.logger.log('Requesting Avatar for ' + maskEmail(avatarRequest.email) + ' from GitLab');

		let triggeredOnError = false;
		const onError = () => {
			if (!triggeredOnError) {
				// If an error occurs, try again after 5 minutes
				triggeredOnError = true;
				this.gitLabTimeout = t + 300000;
				this.queue.addItem(avatarRequest, this.gitLabTimeout, false);
			}
		};

		// A Personal Access Token is optional: unauthenticated requests use a lower rate limit,
		// but no credentials are shipped with the extension
		const headers: { [header: string]: string } = { 'User-Agent': 'git-graph-rs' };
		const gitlabToken = getConfig().gitlabToken;
		if (gitlabToken !== '') {
			headers['Private-Token'] = gitlabToken;
		}

		https.get({
			hostname: 'gitlab.com', path: '/api/v4/avatar?email=' + encodeURIComponent(avatarRequest.email) + '&size=162',
			headers: headers,
			agent: false, timeout: 15000
		}, (res) => {
			let respBody = '';
			let respBytes = 0;
			res.on('data', (chunk: Buffer) => {
				respBytes += chunk.length;
				if (respBytes > AVATAR_MAX_BYTES) {
					res.destroy(new Error('avatar metadata too large'));
					return;
				}
				respBody += chunk;
			});
			res.on('end', async () => {
				if (res.headers['ratelimit-remaining'] === '0') {
					// If the GitLab Api rate limit was reached, store the gitlab timeout to prevent subsequent requests
					if (/^\d+$/.test(<string>res.headers['ratelimit-reset'] ?? '')) {
						this.gitLabTimeout = parseInt(<string>res.headers['ratelimit-reset']) * 1000;
					} else {
						this.gitLabTimeout = Math.max(Number.isFinite(this.gitLabTimeout) ? this.gitLabTimeout : 0, t + 600000);
					}
					this.logger.log('GitLab API Rate Limit Reached - Paused fetching from GitLab until the Rate Limit is reset');
				}

				if (res.statusCode === 200) { // Success
					let result: any;
					try {
						result = JSON.parse(respBody);
					} catch (error) {
						this.logger.log('GitLab API returned a malformed response for ' + maskEmail(avatarRequest.email));
						result = null;
					}
					if (result && typeof result.avatar_url === 'string') { // Avatar url found
						const img = await this.downloadAvatarImage(avatarRequest.email, result.avatar_url);
						if (img !== null) {
							this.saveAvatar(avatarRequest.email, img, false);
						} else {
							this.logger.log('Failed to download avatar from GitLab for ' + maskEmail(avatarRequest.email));
						}
						return;
					}
				} else if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 429) {
					// Rate limited or auth failure: wait for the announced reset, or at least a
					// bounded 10-minute backoff.
					this.gitLabTimeout = Math.max(Number.isFinite(this.gitLabTimeout) ? this.gitLabTimeout : 0, t + 600000);
					if (/^\d+$/.test(<string>res.headers['ratelimit-reset'] ?? '')) {
						this.gitLabTimeout = Math.max(this.gitLabTimeout, parseInt(<string>res.headers['ratelimit-reset']) * 1000);
					}
					this.queue.addItem(avatarRequest, this.gitLabTimeout, false);
					return;
				} else if (res.statusCode! >= 500) {
					// If server error, try again after 10 minutes
					this.gitLabTimeout = t + 600000;
					this.queue.addItem(avatarRequest, this.gitLabTimeout, false);
					return;
				}
				this.fetchFromGravatar(avatarRequest); // Fallback to Gravatar
			});
			res.on('error', onError);
		}).on('error', onError)
			// The timeout option only emits an event — without a listener a stalled connection is
			// never torn down (and this avatar's queue slot was already consumed)
			.on('timeout', function (this: http.ClientRequest) {
				this.destroy(new Error('avatar request timed out'));
			});
	}

	/**
	 * Fetch an avatar from Gravatar.
	 * @param avatarRequest The avatar request to fetch.
	 */
	private async fetchFromGravatar(avatarRequest: AvatarRequestItem) {
		this.logger.log('Requesting Avatar for ' + maskEmail(avatarRequest.email) + ' from Gravatar');
		const hash: string = crypto.createHash('md5').update(avatarRequest.email.trim().toLowerCase()).digest('hex');

		let img = await this.downloadAvatarImage(avatarRequest.email, 'https://secure.gravatar.com/avatar/' + hash + '?s=162&d=404'), identicon = false;
		if (img === null) {
			img = await this.downloadAvatarImage(avatarRequest.email, 'https://secure.gravatar.com/avatar/' + hash + '?s=162&d=identicon');
			identicon = true;
		}

		if (img !== null) {
			this.saveAvatar(avatarRequest.email, img, identicon);
		} else {
			this.logger.log('No Avatar could be found for ' + maskEmail(avatarRequest.email));
		}
	}

	/**
	 * Download and save an avatar image.
	 * @param email The email address identifying the avatar.
	 * @param imageUrl The URL the avatar can be downloaded from.
	 * @returns A promise that resolves to the image name of the avatar on disk, or NULL if downloading failed.
	 */
	private downloadAvatarImage(email: string, imageUrl: string, redirectsRemaining: number = AVATAR_MAX_REDIRECTS): Promise<string | null> {
		this.inFlightDownloads++;
		return (new Promise<string | null>((resolve) => {
			let imgUrl: URL;
			try {
				imgUrl = new URL(imageUrl);
			} catch (_) {
				resolve(null);
				return;
			}
			if (imgUrl.protocol !== 'https:') {
				resolve(null);
				return;
			}
			const hash = crypto.createHash('md5').update(email).digest('hex');

			let completed = false;
			const complete = (fileName: string | null = null) => {
				if (!completed) {
					completed = true;
					resolve(fileName);
				}
			};

			const lookupHost = imgUrl.hostname.replace(/^\[|\]$/g, '');
			if (isPrivateHostnameOrIp(lookupHost)) {
				complete();
				return;
			}

			const checkHost = net.isIP(lookupHost) !== 0
				? Promise.resolve(!isPrivateIp(lookupHost))
				: new Promise<boolean>((res) => {
					dns.lookup(lookupHost, { all: true }, (err, addresses) => {
						if (err || !addresses || addresses.length === 0) res(false);
						else res(addresses.every((addr) => !isPrivateIp(addr.address)));
					});
				});

			checkHost.then((allowed) => {
				if (!allowed) {
					complete();
					return;
				}
				const req = https.get({
					hostname: lookupHost,
					port: imgUrl.port ? parseInt(imgUrl.port, 10) : 443,
					path: imgUrl.pathname + imgUrl.search,
					headers: { 'User-Agent': 'git-graph-rs' },
					agent: false, timeout: 15000
				}, (res) => {
					if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && typeof res.headers.location === 'string') {
						res.resume();
						if (redirectsRemaining <= 0) {
							complete();
							return;
						}
						let nextUrl: string;
						try {
							nextUrl = new URL(res.headers.location, imgUrl.href).toString();
						} catch (_) {
							complete();
							return;
						}
						this.downloadAvatarImage(email, nextUrl, redirectsRemaining - 1).then(complete, () => complete());
						return;
					}
					const contentType = res.headers['content-type'];
					if (res.statusCode !== 200) {
						res.resume();
						complete();
						return;
					}
					const mimeParts = typeof contentType === 'string' ? contentType.split(';')[0].trim().toLowerCase().split('/') : [];
					let format = mimeParts.length === 2 && mimeParts[0] === 'image' ? mimeParts[1] : undefined;
					if (format === undefined || ['jpeg', 'jpg', 'png', 'gif', 'webp', 'x-ms-bmp', 'svg+xml'].indexOf(format) === -1) {
						res.resume();
						this.logger.log('Avatar from ' + imgUrl.hostname + ' had an unsupported content type "' + contentType + '" for ' + maskEmail(email));
						complete();
						return;
					}
					format = format === 'svg+xml' ? 'svg' : (format === 'x-ms-bmp' ? 'bmp' : format);

					const imageBufferArray: Buffer[] = [];
					let totalBytes = 0;
					let aborted = false;
					res.on('data', (chunk: Buffer) => {
						totalBytes += chunk.length;
						if (totalBytes > AVATAR_MAX_BYTES) {
							aborted = true;
							req.destroy(new Error('avatar image too large'));
							complete();
							return;
						}
						imageBufferArray.push(chunk);
					});
					res.on('end', () => {
						if (aborted) return;
						const fileName = hash + '.' + format;
						const targetPath = path.join(this.avatarStorageFolder, fileName);
						const tempPath = targetPath + '.' + process.pid + '.' + Date.now() + '.tmp';
						fs.writeFile(tempPath, Buffer.concat(imageBufferArray), (writeErr) => {
							if (writeErr) {
								fs.unlink(tempPath, () => { });
								complete();
								return;
							}
							fs.rename(tempPath, targetPath, (renameErr) => {
								if (renameErr) {
									fs.unlink(tempPath, () => { });
									complete();
								} else {
									complete(fileName);
								}
							});
						});
					});
					res.on('error', () => complete());
				}).on('error', () => complete())
					.on('timeout', function (this: http.ClientRequest) {
						this.destroy(new Error('avatar request timed out'));
					});
			}, () => complete());
		})).catch(() => null).finally(() => {
			this.inFlightDownloads--;
		});
	}

	/**
	 * Emit an AvatarEvent to any listeners.
	 * @param email The email address identifying the avatar.
	 * @returns A promise indicating if the event was emitted successfully.
	 */
	private emitAvatar(email: string) {
		return new Promise<boolean>((resolve, reject) => {
			if (this.avatarEventEmitter.hasSubscribers()) {
				this.getAvatarImage(email).then((image) => {
					if (image === null) {
						reject();
					} else {
						this.avatarEventEmitter.emit({
							email: email,
							image: image
						});
						resolve(true);
					}
				});
			} else {
				resolve(false);
			}
		});
	}

	/**
	 * Save an avatar in the cache.
	 * @param email The email address identifying the avatar.
	 * @param image The image name of the avatar on disk.
	 * @param identicon Whether this avatar is an identicon.
	 */
	private saveAvatar(email: string, image: string, identicon: boolean) {
		if (hasOwn.call(this.avatars, email)) {
			const previousImage = this.avatars[email].image;
			if (!identicon || this.avatars[email].identicon) {
				this.avatars[email].image = image;
				this.avatars[email].identicon = identicon;
				if (previousImage && previousImage !== image && path.basename(previousImage) === previousImage) {
					fs.unlink(this.avatarStorageFolder + '/' + previousImage, () => { });
				}
			}
			this.avatars[email].timestamp = (new Date()).getTime();
		} else {
			this.avatars[email] = { image: image, timestamp: (new Date()).getTime(), identicon: identicon };
		}
		this.extensionState.saveAvatar(email, this.avatars[email]);
		this.trimAvatarCache();
		this.logger.log('Saved Avatar for ' + maskEmail(email));
		this.emitAvatar(email).then(
			(sent) => this.logger.log(sent
				? 'Sent Avatar for ' + maskEmail(email) + ' to the Git Graph View'
				: 'Avatar for ' + maskEmail(email) + ' is ready to be used the next time the Git Graph View is opened'
			),
			() => this.logger.log('Failed to Send Avatar for ' + maskEmail(email) + ' to the Git Graph View')
		);
	}

	private trimAvatarCache() {
		const keys = Object.keys(this.avatars);
		if (keys.length <= AVATAR_CACHE_MAX_ENTRIES) return;
		keys.sort((a, b) => this.avatars[a].timestamp - this.avatars[b].timestamp);
		const evict = keys.slice(0, keys.length - AVATAR_CACHE_MAX_ENTRIES);
		for (const email of evict) {
			this.deleteAvatarImage(this.avatars[email]);
			delete this.avatars[email];
		}
		this.extensionState.removeAvatarsFromCache(evict);
	}
}

/**
 * Represents a queue of avatar requests, ordered by their `checkAfter` value.
 */
class AvatarRequestQueue {
	private queue: AvatarRequestItem[] = [];
	private itemsAvailableCallback: () => void;

	/**
	 * Create an Avatar Request Queue.
	 * @param itemsAvailableCallback A callback that is invoked when the queue transitions from having no items, to having at least one item.
	 */
	constructor(itemsAvailableCallback: () => void) {
		this.itemsAvailableCallback = itemsAvailableCallback;
	}

	/**
	 * Create and add a new avatar request to the queue.
	 * @param email The email address identifying the avatar.
	 * @param repo The repository that the avatar is used in.
	 * @param remote The remote that the avatar can be fetched from.
	 * @param commits The commits that reference the avatar.
	 * @param immediate Whether the avatar should be fetched immediately.
	 */
	public add(email: string, repo: string, remote: string | null, commits: string[], immediate: boolean) {
		const existingRequest = this.queue.find((request) => request.email === email && request.repo === repo);
		if (existingRequest) {
			commits.forEach((commit) => {
				if (!existingRequest.commits.includes(commit)) {
					existingRequest.commits.push(commit);
				}
			});
		} else {
			this.insertItem({
				email: email,
				repo: repo,
				remote: remote,
				commits: commits,
				checkAfter: immediate || this.queue.length === 0
					? 0
					: this.queue[this.queue.length - 1].checkAfter + 1,
				attempts: 0
			});
		}
	}

	/**
	 * Add an existing avatar request item back onto the queue.
	 * @param item The avatar request item.
	 * @param checkAfter The earliest time the avatar should be requested.
	 * @param failedAttempt Did the fetch attempt fail.
	 */
	public addItem(item: AvatarRequestItem, checkAfter: number, failedAttempt: boolean) {
		item.checkAfter = checkAfter;
		if (failedAttempt) item.attempts++;
		this.insertItem(item);
	}

	/**
	 * Check if there are items in the queue.
	 * @returns TRUE => Items in the queue, FALSE => Queue is empty.
	 */
	public hasItems() {
		return this.queue.length > 0;
	}

	/**
	 * Take the next item from the queue if an item is available.
	 * @returns An avatar request item, or NULL if no item is available.
	 */
	public takeItem() {
		if (this.queue.length > 0 && this.queue[0].checkAfter < (new Date()).getTime()) return this.queue.shift()!;
		return null;
	}

	/**
	 * Insert an avatar request item into the queue.
	 * @param item The avatar request item.
	 */
	private insertItem(item: AvatarRequestItem) {
		let l = 0, r = this.queue.length - 1, c, prevLength = this.queue.length;
		while (l <= r) {
			c = l + r >> 1;
			if (this.queue[c].checkAfter <= item.checkAfter) {
				l = c + 1;
			} else {
				r = c - 1;
			}
		}
		this.queue.splice(l, 0, item);
		if (prevLength === 0) this.itemsAvailableCallback();
	}
}

/**
 * Mask an email address for logging.
 * @param email The string containing the email address.
 * @returns The masked email address.
 */
function maskEmail(email: string) {
	const at = email.indexOf('@');
	return (at >= 0 ? email.substring(0, at) : '') + '@*****';
}

function isPrivateHostnameOrIp(hostname: string): boolean {
	const lower = hostname.toLowerCase();
	if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local')) return true;
	return net.isIP(lower) !== 0 && isPrivateIp(lower);
}

function isPrivateIp(address: string): boolean {
	const normalized = address.toLowerCase().startsWith('::ffff:') ? address.substring(7) : address.toLowerCase();
	if (net.isIPv4(normalized)) {
		const parts = normalized.split('.').map((n) => parseInt(n, 10));
		return parts[0] === 0 || parts[0] === 10 || parts[0] === 127
			|| (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127)
			|| (parts[0] === 169 && parts[1] === 254)
			|| (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
			|| (parts[0] === 192 && parts[1] === 168);
	}
	return normalized === '::1' || normalized === '::'
		|| normalized.startsWith('fc') || normalized.startsWith('fd')
		|| normalized.startsWith('fe80:');
}

export interface Avatar {
	image: string;
	timestamp: number;
	identicon: boolean;
}

export type AvatarCache = { [email: string]: Avatar };

interface AvatarRequestItem {
	email: string;
	repo: string;
	remote: string | null;
	commits: string[];
	checkAfter: number;
	attempts: number;
}

interface GitHubRemoteSource {
	readonly type: 'github';
	readonly owner: string;
	readonly repo: string;
}

export interface AvatarEvent {
	email: string;
	image: string;
}

interface GitLabRemoteSource {
	readonly type: 'gitlab';
}

interface GravatarRemoteSource {
	readonly type: 'gravatar';
}

type RemoteSource = GitHubRemoteSource | GitLabRemoteSource | GravatarRemoteSource;
