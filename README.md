# P2P Transfer (frontend + signaling)
P4Transfer is a secure, privacy preserving browser-to-browser file transfer application, utilizing signaling for client discovery and communication channel establishment.

# Local Deployment:
## Requirements
- Node.js 20 or later
- npm

## Install dependencies
From the project directory:
```bash
npm install
```

## Run in development
Start the signaling server in one terminal:
```bash
npm run dev:server
```

It listens on `http://localhost:8080`.

In a second terminal, start the Vite development server:
```bash
npm run dev
```

Open the URL Vite prints—usually **http://localhost:5173**. The Vite configuration forwards WebSocket signaling requests to the local signaling server.

To try a transfer, open the app in two browser tabs or windows, create a transfer in one, and use its link in the other.

## Run a production build locally

Build the app:
```bash
npm run build
```

This runs the TypeScript check and creates the production frontend in `dist/`.

Start the server:
```bash
npm start
```

Open **http://localhost:8080**. The Node server serves the built frontend and handles signaling.

To use a different port in PowerShell:
```powershell
$env:PORT = "3000"
npm start
```

Then open **http://localhost:3000**.
### Notes
- `localhost` is treated as a secure browser context, which the app requires for WebRTC and browser encryption.
- Accessing the app from another device using a LAN IP generally requires HTTPS; plain HTTP on a LAN address may not be accepted as a secure context.
- WebRTC uses Google’s public STUN server for connection discovery, so network access may be needed for peer connections.


# Sending File:
P4Transfer allows users to exchange a single file of up to 20GB in size, over a private and secure peer-to-peer channel.
### Roles:
- Sender - Chooses file, creates room, shares link with receiver over a third secure channel, allows/denies entry
- Receiver - Joins room via shared link, accepts file receival after all previous checks pass, downloads file

### 1) Sender:
1. The sender, who wishes to send a file to the receiver, initiates the process by clicking on the 'Send a file' button, which will them bring the user to a menu prompting them to select the file they wish to share
2. Upon selection, the 'Create secure link' button will get enabled
3. Upon clicking the 'Create secure link' button, the sender has officially [opened a new room](P4Transfer%20Operational%20Documentation.md#room-creation), which has is temporary and short-lived, with an expiration limit of 5 minutes. Upon creation, the sender is shown a copiable link as well as QR code representation of the link, that is then to be shared with the receiver over a third secure channel.
### 2) Receiver:
4. The receiver then either enters the provided link directly into the browser or otherwise navigates to the 'Receive a file' menu via the button found in the main screen of the application, upon which they are shown a text field that accepts the link and allows the receiver to join given the link provided is valid via the 'Join' button.
### 3) Sender:
5. Upon a successful join request sent from the receiver, the sender will be prompted to allow or deny the joining party
6. If allowed, unique codes are calculated and shown to both peers, who are prompted to [confirm the codes match or differ](P4Transfer%20Operational%20Documentation.md#finalization) via a third secure channel.
### 4) Receiver:
7. Upon successful validation, the receiver is then prompted to either accept or refuse the file.
8. If accepted, the file will begin [downloading](P4Transfer%20Operational%20Documentation.md#data-transfer).

# Security and Privacy:
The transfer goes through two main phases, which are [room creation](P4Transfer%20Operational%20Documentation.md#room-creation), [joining](P4Transfer%20Operational%20Documentation.md#joining-rooms), [WebRTC channel establishment](P4Transfer%20Operational%20Documentation.md#webrtc-connection-setup), and [file transfer](P4Transfer%20Operational%20Documentation.md#data-transfer).

### Room Creation and Joining:
Communication regarding room creation, joining as well as communication regarding the establishment of the WebRTC channels goes through a signaling server. The signaling server handles two kinds of requests - **room management** and **WebRTC establishment.**
- Room Management - These are status messages that contain the status of the room (such as 'peer-joined', 'create-room', 'verifying' etc.) and the room ID. These are read by the signaling server in the clear but are secured in transit by WSS (WebSocket Secure).
- WebRTC - These messages are used to establish the WebRTC connection, these are only relayed by the signaling server, who in any case is not able to read them, since they are encrypted by the users.
### WebRTC:
WebRTC is a technology that is built into major browsers, that allows for the real-time transfer of data between two browsers.

### Confidentiality
Confidentiality is provided all throughout the various application processes via WSS for the signaling data-in-transit, client-side encryption for the WebRTC establishment communication and DTLS for the actual data transfer, secured directly by WebRTC.

### Privacy:
Privacy throughout the application first via the P2P model - only utilizing a signaling server and STUN technology in order to establish communication channels. This model allows for sensitive data to only be visible to the two peers with:
- Secret is contained within link, which is generated on the senders browser, and loaded by the receiver's browser
- The above allows for the signaling encryption keys to exist only on the client side
The application also provides privacy by various checks such as:
- Per-Room peer limit (2 peers per room)
- Joining confirmation
- SAS Code matching
- File transfer confirmation

For more information regarding the application's functionality, refer to the [P4Transfer Operational Documentation](P4Transfer%20Operational%20Documentation.md).