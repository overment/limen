import { readComments } from "../github/comments.ts";
import { appReviews, builderComments } from "../github/owner-task.ts";
import { readReviews } from "../github/reviews.ts";
import type { Host } from "./tick-state.ts";

export const pullReviews = (host: Host, issue: number, pull: number) =>
	host.taskOwnerId ? appReviews(host, issue, pull, host.reviewerLogin) : readReviews(host.gh, host.repository, pull);

export const pullComments = (host: Host, issue: number, pull: number) =>
	host.taskOwnerId ? builderComments(host, issue, pull) : readComments(host.gh, host.repository, pull);
