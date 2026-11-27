// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

contract NativeDepositForwarder {
    address payable public immutable recipient;

    error TransferFailed();

    constructor(address payable destination) {
        recipient = destination;
    }

    receive() external payable {}

    function collect() external returns (uint256 amount) {
        amount = address(this).balance;
        if (amount != 0) {
            (bool sent,) = recipient.call{value: amount}("");
            if (!sent) revert TransferFailed();
        }
    }
}

contract NativeDepositFactory {
    address public immutable admin;
    uint256 public currentVersion;
    mapping(uint256 => address payable) public recipients;

    error InvalidRecipient();
    error Unauthorized();
    event RecipientChanged(uint256 indexed version, address indexed recipient);
    event Collected(address indexed deposit, address indexed recipient, uint256 amount);

    constructor(address administrator, address payable initialRecipient) {
        if (administrator == address(0)) revert Unauthorized();
        admin = administrator;
        _addRecipient(initialRecipient);
    }

    function setRecipient(address payable recipient) external {
        if (msg.sender != admin) revert Unauthorized();
        _addRecipient(recipient);
    }

    function _addRecipient(address payable recipient) private {
        if (recipient == address(0) || recipient == address(this)) revert InvalidRecipient();
        recipients[++currentVersion] = recipient;
        emit RecipientChanged(currentVersion, recipient);
    }

    function addressFor(uint256 version, bytes32 invoiceSalt) public view returns (address) {
        address recipient = recipients[version];
        if (recipient == address(0)) revert InvalidRecipient();
        bytes32 salt = keccak256(abi.encode(version, invoiceSalt));
        bytes32 codeHash = keccak256(abi.encodePacked(type(NativeDepositForwarder).creationCode, abi.encode(recipient)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, codeHash)))));
    }

    function collect(uint256 version, bytes32 invoiceSalt) external {
        address target = addressFor(version, invoiceSalt);
        if (target.code.length == 0) {
            new NativeDepositForwarder{salt: keccak256(abi.encode(version, invoiceSalt))}(recipients[version]);
        }
        uint256 amount = NativeDepositForwarder(payable(target)).collect();
        if (amount != 0) emit Collected(target, recipients[version], amount);
    }
}
