import {linkedPackage} from '@_linked/core/utils/Package';
const registration=linkedPackage('@linked.cm/sessions',{baseUri:'https://linked.cm/'});
export const {linkedShape,linkedUtil,getPackageShape,packageExports}=registration;
export const packageName=registration.packageName;
