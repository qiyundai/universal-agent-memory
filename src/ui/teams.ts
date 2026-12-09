import type { Teams } from '../teams'
import { document, html, type SignOut, vaultUrl } from './views'

type Team = Awaited<ReturnType<Teams['list']>>[number]
type TeamDetails = Awaited<ReturnType<Teams['details']>>

export const teamsPath = '/vault/teams'

export function teamUrl(team?: string) {
  return team ? `${teamsPath}?team=${encodeURIComponent(team)}` : teamsPath
}

function hidden(name: string, value: string) {
  return `<input type="hidden" name="${name}" value="${html(value)}">`
}

function teamForm(csrf: string, intent: string, heading: string, body: string, team?: string) {
  return `<form class="panel panel-body stack" method="post" action="${teamsPath}" aria-labelledby="${heading}">
    ${hidden('csrf', csrf)}${hidden('intent', intent)}${team ? hidden('team', team) : ''}${body}</form>`
}

function titleField(id: string, label: string) {
  return `<div class="field"><label for="${id}">${label}</label>
    <input class="input" id="${id}" name="title" type="text" maxlength="160" required></div>`
}

function frame(title: string, body: string, signOut: SignOut) {
  return document(title, `<main id="main" class="workspace"><div class="library stack">
    <nav aria-label="Breadcrumb"><ul class="breadcrumbs"><li><a href="/vault">Vault</a></li>
    <li><a href="${teamsPath}">Teams</a></li></ul></nav>
    ${body}</div></main>`, signOut)
}

export function teamsPage(teams: Team[], csrf: string, signOut: SignOut) {
  return frame('Teams', `<h1 class="view-title">Teams</h1>
    ${teams.length ? `<ul class="library-files" role="list">${teams.map((team) => `<li class="library-file">
      <a class="file-link" href="${html(teamUrl(team.id))}">${html(team.title)}</a></li>`).join('')}</ul>` :
      '<p class="quiet">You have no team memberships.</p>'}
    ${teamForm(csrf, 'create', 'new-team', `<h2 id="new-team">Create a team</h2>
      ${hidden('request', crypto.randomUUID())}${titleField('team-title', 'Team name')}
      <div><button class="button button-primary" type="submit">Create team</button></div>`)}`, signOut)
}

export function teamPage(details: TeamDetails, csrf: string, signOut: SignOut, invitation?: string) {
  const { team, authorizedSpaces, spaces, members, grants, invitations } = details
  const spacesList = authorizedSpaces.length ? `<ul class="library-files" role="list">${authorizedSpaces.map((space) => `<li class="library-file">
    <a class="file-link" href="${html(vaultUrl({ space: space.id }))}">${html(space.title)}</a><span class="quiet">${html(space.role)}</span></li>`).join('')}</ul>` :
    '<p class="quiet">You have no memory space grants in this team.</p>'
  const managedSpaces = authorizedSpaces.some((space) => space.role === 'manager')
    ? `<p><a class="button" href="/vault/export?scope=team&amp;team=${encodeURIComponent(team.id)}">Export managed spaces</a></p>` : ''
  const content = `<h1 class="view-title">${html(team.title)}</h1>
    <section class="stack" aria-labelledby="team-spaces"><h2 id="team-spaces">Your memory spaces</h2>${spacesList}${managedSpaces}</section>`
  if (team.role === 'member') return frame(team.title, content, signOut)
  const unmanagedMembers = members.filter((member) => team.role === 'owner' || member.role === 'member')
  const spaceOptions = spaces.map((space) => `<option value="${html(space.id)}">${html(space.title)}</option>`).join('')
  const memberOptions = unmanagedMembers.map((member) => `<option value="${html(member.id)}">${html(member.email)}</option>`).join('')
  const grantList = members.map((member) => {
    const list = grants.filter((grant) => grant.membership_id === member.id).map((grant) => {
      const space = spaces.find((candidate) => candidate.id === grant.space_id)
      return `<li>${html(space?.title)} · ${html(grant.role)}</li>`
    }).join('')
    return `<li class="stack-tight"><strong>${html(member.email)}</strong><span class="quiet">${html(member.role)}</span>
      ${list ? `<ul>${list}</ul>` : ''}</li>`
  }).join('')
  const invitationList = invitations.length ? `<ul class="review-list" role="list">${invitations.map((item) => `<li>
    <form class="row row-spread" method="post" action="${teamsPath}" aria-label="Revoke invitation for ${html(item.email)}">
      ${hidden('csrf', csrf)}${hidden('intent', 'revoke_invite')}${hidden('team', team.id)}${hidden('invitation', item.id)}
      <span>${html(item.email)} · ${html(item.space)}</span><button class="button" type="submit">Revoke</button>
    </form></li>`).join('')}</ul>` : ''
  const inviteLink = invitation ? `<div class="field"><label for="invitation-link">Invitation link</label>
    <input class="input" id="invitation-link" type="url" value="${html(invitation)}" readonly>
    <p class="quiet">Send this link to the invitee. It expires in seven days.</p></div>` : ''
  return frame(team.title, `${content}
    ${teamForm(csrf, 'create_space', 'create-team-space', `<h2 id="create-team-space">Create a shared space</h2>
      ${hidden('request', crypto.randomUUID())}${titleField('space-title', 'Space name')}
      <div><button class="button" type="submit">Create space</button></div>`, team.id)}
    <section class="panel panel-body stack" aria-labelledby="members"><h2 id="members">Members</h2>
      <ul class="review-list" role="list">${grantList}</ul></section>
    ${teamForm(csrf, 'invite', 'invite-member', `<h2 id="invite-member">Invite a member</h2>
      <div class="field"><label for="invite-email">Email address</label>
        <input class="input" id="invite-email" name="email" type="email" maxlength="254" required></div>
      <div class="field"><label for="invite-space">Initial read access</label>
        <select class="input" id="invite-space" name="space" required>${spaceOptions}</select></div>
      <div><button class="button button-primary" type="submit">Create invitation</button></div>
      ${inviteLink}`, team.id)}
    ${invitationList}
    ${unmanagedMembers.length ? teamForm(csrf, 'grant', 'space-access', `<h2 id="space-access">Space access</h2>
      <div class="field"><label for="grant-member">Member</label><select class="input" id="grant-member" name="member" required>${memberOptions}</select></div>
      <div class="field"><label for="grant-space">Space</label><select class="input" id="grant-space" name="space" required>${spaceOptions}</select></div>
      <div class="field"><label for="grant-role">Access</label><select class="input" id="grant-role" name="role">
        <option value="reader">Reader</option><option value="editor">Editor</option><option value="manager">Manager</option>
        <option value="none">Remove access</option></select></div>
      <div><button class="button" type="submit">Save access</button></div>`, team.id) : ''}
    ${unmanagedMembers.length ? teamForm(csrf, 'member', 'member-access', `<h2 id="member-access">Membership</h2>
      <div class="field"><label for="membership-member">Member</label>
        <select class="input" id="membership-member" name="member" required>${memberOptions}</select></div>
      <div class="field"><label for="membership-role">Change</label><select class="input" id="membership-role" name="role">
        ${team.role === 'owner' ? '<option value="member">Make member</option><option value="admin">Make admin</option><option value="owner">Make owner</option>' : ''}
        <option value="none">Remove from team</option></select></div>
      <div><button class="button" type="submit">Save membership</button></div>`, team.id) : ''}`, signOut)
}

export function teamInvitationPage(invitation: Awaited<ReturnType<Teams['invitation']>>, code: string, csrf: string, signOut: SignOut) {
  return frame('Team invitation', `<h1 class="view-title">Team invitation</h1>
    ${teamForm(csrf, 'accept', 'join-team', `<h2 id="join-team">Join ${html(invitation.title)}</h2>
      <p>You’ll receive read access to ${html(invitation.space_title)}.</p>${hidden('code', code)}
      <div><button class="button button-primary" type="submit">Accept invitation</button></div>`)}`, signOut)
}
