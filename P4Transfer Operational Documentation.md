# Room Creation:
The sender first tries to create a room, what they do is they generate a secret, which is an array of 16 bytes, which gets encoded into 22 characters. HKDF is used to use this secret and derive the room ID and symmetric encryption key that will be used for the signaling communication. The sender then sends a web socket message to the signaling server to request a room be created, containing within the message the request type and room ID.

The server checks if the room already exists, if not, it stores it and maps the room ID to the information regarding the created room (such as currently connected peers), and then sends a response to the sender confirming the creation of the room. 

Once the room is created, the browser shows the sender a generated link containing the generated secret, the link can also be shared via QR code. - This process takes place on the client and the signaling server never sees the secret.

# Joining Rooms:
After a room has been created, a receiver of a file can join the room by using the link provided to them through a third secure channel by the sender.
The receiver, upon entering the link either directly via browser or inside the input field in the app, reads the secret contained within the link and derives the same room ID and encryption key. It then uses the room ID to send a request to join the room to the server, which finds the room and sends a join request message to the sender after checking that the room does not exceed the maximum number of users (which is set to 2), upon which the sender has an option to either decline and terminate the connection or allow the receiver to join.

# WebRTC Connection Setup:
After the approval, the sender creates an RTC connection object, which manages ICE, DTLS and data channels for the senders browser. This object is then used to create the data channel and SDP (Session Description Protocol - which describes the to-be connection) and ICE candidate gathering. (ICE candidates help in establishing the path to reach each peer)

## SDP and ICE Exchange:
The following two processes happen simultaneously.
### SDP Exchange:
The sender then encrypts the payload containing the SDP using the derived signaling key from the secret, and sends it to the signaling server who finds the other peer and forwards the message.
The receiver uses the same key and the additional information in the message to decrypt and verify it.
Upon successful receipt, the receiver then starts its own RTC connection object, sets the remote description using the sender's received offer, generates an SDP answer, and relays that answer back to the sender.
The sender goes through the same process of decryption and verification, then sets its remote description using the receiver's answer.
Now, both peers have exchanged the SDP offer and answer needed to establish the connection.

### ICE Exchange:
Each peer utilizes STUN servers in order to form ICE candidates. A STUN server is a server that returns to the sender the source IP and port through which the sender had sent their request. (P4Transfer utilizes googles open STUN server and does not host any private infrastructure) The peers then relay to each other their ICE candidates, upon which ICE then tries different paths to find a working one through which the other peer is reachable.

## Finalization:
After ICE finds a suitable path, a data channel opens, upon the signaling server stops handling the connection. But before file transfer is started, each peer calculates a SAS (Short Authentication String) utilizing the DTLS fingerprints derived from the SDP. The application prompts the peers to confirm the code matches, which is done via a third secure channel.
Upon confirmation, the receiver is prompted to consent to the data transfer.

# Data Transfer:
### Metadata being sent:
After the confirmation of the SAS the sender sends the file metadata, containing information regarding the proposed file name, size, chunk layout and MIME type. WebRTC handles the encryption process for the data send via the open channel.
The receiver then looks at the metadata and validates it against things such as the maximum file size and chunk size in comparison to the total chunks.

### Preparation:
Upon accepting, the preparations for the receival of the file are started.
First, the receiver initializes a sink (a wrapper for incoming bytes) and a Receiver, which will handle the logic. Then the receiver sends the ACCEPT signal.

### Sending File - Process:
The sender reads the file in 16 KiB slices, updating a SHA-256 hash with the contents as they are read. The chunks sent are also numbered, which allows the receiver to verify whether everything arrived in the expected order. The sender keeps track of acknowledged chunks and limits unacknowledged data to 256 chunks (4 MiB). It also pauses when the WebRTC send buffer exceeds 1 MiB and resumes below the 256 KiB low-water threshold.
The receiver sends acknowledgements after every 64 chunks that have been written to its sink.

The receiver, upon receiving a chunk, it decodes it, validates it (if the chunk is larger than the allowed amount, if it arrived out of order, if it received more chunks than it was declared and if the chunk length matches the remaining file size), upon which it writes the bytes, updates its hasher and advances its counters. The application shows a progress bar, which is updated on every 16 chunks and on the final chunk, with the senders bar being updated on chunks sent and receiver on chunks received.
This processing is done asynchronously, with the receiver queueing the chunks.

Upon the receival of the final chunk, the receiver checks the received and expected hash values to check for file integrity, and if the checks pass, the UI confirms the file transfer as successful and prompts the users to return to the main screen.

